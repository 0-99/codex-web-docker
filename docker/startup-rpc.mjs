import readline from "node:readline";
import { WebSocket } from "ws";

// Desktop's startup helper speaks a small JSONL protocol without initialize.
// The external server speaks regular RPC. Keep this short-lived connection
// independent of the chat relay, its reconnect state and its status reporter.
export async function startupRpc(connection, args) {
  const print = args.includes("--print-startup-config");
  const info = args.indexOf("--startup-client-info");
  const clientInfo =
    info < 0 ? { name: "codex_web", version: "1" } : JSON.parse(args[info + 1]);
  const socket = new WebSocket(connection.url, {
    ...connection.options,
    handshakeTimeout: 10000,
    perMessageDeflate: false,
  });
  const pending = new Map();
  let nextId = 0;
  let input;
  function send(message) {
    socket.send(JSON.stringify(message));
  }
  function output(message) {
    process.stdout.write(JSON.stringify(message) + "\n");
  }
  function call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }
  socket.on("message", (raw) => {
    let packet;
    try {
      packet = JSON.parse(String(raw));
    } catch {
      socket.terminate();
      return;
    }
    if (packet?.method) {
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
    if (!request) return;
    pending.delete(packet.id);
    request.resolve(packet);
  });
  socket.on("close", () => {
    for (const request of pending.values())
      request.reject(new Error("Startup connection closed"));
    input?.close();
    process.stdin.pause();
  });
  socket.on("error", () => socket.terminate());
  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("close", () =>
        reject(new Error("Startup connection failed")),
      );
    });
    const init = await call("initialize", {
      clientInfo,
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    });
    if (init.error) throw new Error("Startup initialization rejected");
    send({ method: "initialized" });
    // Ordinary configRequirements/read lacks the helper's appServerVersion.
    // Use the remote handshake, never the Docker image's version pin.
    const version = init.result?.userAgent?.match(/^[^/\s]+\/([^\s]+)/)?.[1];
    async function requirements() {
      const reply = await call("configRequirements/read", {});
      if (reply.error) return { error: reply.error };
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
    input = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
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
    // A cancellation must be able to overtake a pending login.
    for await (const line of input) {
      if (line) respond(JSON.parse(line)).catch(() => socket.terminate());
    }
  } finally {
    socket.terminate();
  }
}
