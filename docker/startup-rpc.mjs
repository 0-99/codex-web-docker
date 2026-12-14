import readline from "node:readline";
import { WebSocket } from "ws";

// A new transport may replay the initial read, never an interactive session.
export class StartupConnectionError extends Error {}

// The handshake and first policy read share one retry budget. Preserve
// structured login and configuration errors for Desktop to act on.
function transientStartupError({ code, data }) {
  return (
    (code === -32603 && data == null) ||
    data?.errorCode === "Timeout" ||
    [408, 429, 500, 502, 503, 504].includes(data?.statusCode)
  );
}

// Desktop's startup helper speaks a small JSONL protocol without initialize.
// The external server speaks regular RPC. Keep this short-lived connection
// independent of chat recovery. The caller reports startup attempts separately.
export async function startupRpc(
  connection,
  args,
  handshakeTimeout,
  maxPayload,
  session,
) {
  const print = args.includes("--print-startup-config");
  const info = args.indexOf("--startup-client-info");
  const clientInfo =
    info < 0 ? { name: "codex_web", version: "1" } : JSON.parse(args[info + 1]);
  const socket = new WebSocket(connection.url, {
    ...connection.options,
    handshakeTimeout,
    maxPayload,
    perMessageDeflate: false,
  });
  const pending = new Map();
  let nextId = 0;
  let input;
  let invalidFrame = false;
  let canRetryRead = !args.includes("--startup-sign-out");
  function disconnected(method) {
    // Invalid frames (including oversized replies) need a configuration fix.
    // Reconnecting with identical limits would only repeat the failure.
    const retry =
      !invalidFrame &&
      (method === "initialize" ||
        (method === "configRequirements/read" && canRetryRead));
    const Failure = retry ? StartupConnectionError : Error;
    return new Failure("Startup connection closed");
  }
  function send(message) {
    socket.send(JSON.stringify(message));
  }
  function output(message) {
    process.stdout.write(JSON.stringify(message) + "\n");
  }
  function call(method, params) {
    if (socket.readyState !== WebSocket.OPEN) throw disconnected(method);
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      // Bound the initial exchange just like the normal relay. Interactive
      // OAuth requests can wait for the user and have a separate cancellation.
      const timer =
        method === "initialize" ||
        method === "configRequirements/read" ||
        method === "account/logout"
          ? setTimeout(() => socket.terminate(), handshakeTimeout)
          : undefined;
      pending.set(id, {
        resolve,
        reject,
        timer,
        method,
      });
      send({ id, method, params });
    });
  }
  socket.on("message", (raw) => {
    let packet;
    try {
      packet = JSON.parse(String(raw));
    } catch {
      invalidFrame = true;
      socket.terminate();
      return;
    }
    if (typeof packet?.method === "string") {
      // Only startup OAuth notifications belong on this helper's stdout.
      if (
        !print &&
        packet.method.startsWith("account/gatewayOAuth/") &&
        packet.id == null
      )
        output(packet);
      return;
    }
    const request = pending.get(packet?.id);
    // Only this helper issues requests on the socket. An uncorrelated or
    // malformed reply cannot complete a request. Waiting for the timeout
    // would turn a protocol error into an unlimited reconnect loop.
    if (
      !request ||
      Object.hasOwn(packet, "result") === Object.hasOwn(packet, "error") ||
      (Object.hasOwn(packet, "error") &&
        (!Number.isInteger(packet.error?.code) ||
          typeof packet.error?.message !== "string"))
    ) {
      invalidFrame = true;
      socket.terminate();
      return;
    }
    clearTimeout(request.timer);
    pending.delete(packet.id);
    request.resolve(packet);
  });
  socket.on("close", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(disconnected(request.method));
    }
    pending.clear();
    input?.close();
    process.stdin.pause();
  });
  socket.on("error", (error) => {
    if (error.code?.startsWith("WS_ERR_")) invalidFrame = true;
    socket.terminate();
  });
  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("close", () =>
        reject(new StartupConnectionError("Startup connection failed")),
      );
    });
    const init = await call("initialize", {
      clientInfo,
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    });
    if (init.error) {
      // No account operation has been sent yet, even during sign-out.
      if (transientStartupError(init.error))
        throw new StartupConnectionError(
          "Temporary startup initialization failure",
        );
      throw new Error("Startup initialization rejected");
    }
    send({ method: "initialized" });
    // Ordinary configRequirements/read lacks the helper's appServerVersion.
    // Use the remote handshake, never the Docker image's version pin.
    const version = init.result?.userAgent?.match(/^[^/\s]+\/([^\s]+)/)?.[1];
    async function requirements() {
      const reply = await call("configRequirements/read", {});
      if (reply.error) {
        if (canRetryRead && transientStartupError(reply.error))
          throw new StartupConnectionError("Temporary startup policy failure");
        return { error: reply.error };
      }
      const appServerVersion = reply.result?.appServerVersion ?? version;
      if (
        !appServerVersion ||
        !Object.hasOwn(reply.result ?? {}, "requirements")
      )
        throw new Error("Invalid startup requirements");
      return { appServerVersion, configRequirements: reply.result };
    }
    if (print) {
      if (args.includes("--startup-sign-out")) {
        const logout = await call("account/logout", {});
        if (logout.error) return output({ error: logout.error });
      }
      return output(await requirements());
    }
    async function respond({ id, method, params }) {
      if (method === "configRequirements/read") {
        const reply = await requirements();
        output(
          reply.error
            ? { id, error: reply.error }
            : {
                id,
                result: {
                  ...reply.configRequirements,
                  appServerVersion: reply.appServerVersion,
                },
              },
        );
      } else if (
        method === "account/gatewayOAuth/login" ||
        method === "account/gatewayOAuth/cancel"
      ) {
        output({ ...(await call(method, params)), id });
      } else {
        output({
          id,
          error: { code: -32601, message: "Unsupported startup request" },
        });
      }
    }
    // Desktop waits for the first policy response before any interaction.
    // A one-shot caller may already have closed stdin by the next attempt.
    async function initialRead({ id, method }) {
      session.read = { id, method };
      await respond(session.read);
      delete session.read;
      canRetryRead = false;
    }
    if (session.read) await initialRead(session.read);
    if (process.stdin.readableEnded) return;
    input = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    const active = new Set();
    let failure;
    for await (const line of input) {
      if (!line) continue;
      const request = JSON.parse(line);
      if (canRetryRead && request.method === "configRequirements/read") {
        await initialRead(request);
        continue;
      }
      // Never replay a login, cancellation, or read after an interactive RPC.
      // A cancellation must be able to overtake a pending login.
      canRetryRead = false;
      const task = respond(request)
        .catch((error) => {
          failure = error;
          socket.terminate();
        })
        .finally(() => active.delete(task));
      active.add(task);
    }
    await Promise.all(active);
    if (failure) throw failure;
  } finally {
    input?.close();
    socket.terminate();
  }
}
