// Docker/web-fork integration. Keep policy and presentation out of main.ts.
import fs from "node:fs/promises";
import net from "node:net";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { ServerResponse } from "node:http";
import { pathAtBase } from "./base-path";
import { startRemotePairing } from "./remote-pairing";

type StartupFailure = "startup-policy" | "restricted-network";

declare global {
  // Desktop's policy reader runs in this process before it creates any chat
  // relays. Only an external proxy owns the transport retry schedule.
  var __codexWebStartup: {
    managed: boolean;
    exhausted: boolean;
    loginAttempted: boolean;
    signIn: (url?: string) => void;
    fail: (failureKind?: StartupFailure) => void;
  } | undefined;
}

type Status = {
  phase: string;
  updatedAt: number;
  attempt?: number;
  retryAt?: number;
  completed?: number;
  total?: number;
  failedThreads?: number;
  rpcMethod?: string;
  errorCode?: number | null;
  failureKind?: "retry-exhausted" | "relay-disconnected" | StartupFailure;
};
const phases = new Set([
  "connecting",
  "retry-wait",
  "connected",
  "resuming",
  "ready",
  "degraded",
  "failed",
  "rpc-waiting",
  "rpc-error",
]);
const chatMethods = new Set([
  "thread/start", "thread/read", "thread/resume", "turn/start",
]);

function sameOrigin(headers: import("node:http").IncomingHttpHeaders): boolean {
  try {
    return Boolean(headers.origin && headers.host &&
      new URL(headers.origin).host === headers.host &&
      headers["sec-fetch-site"] !== "cross-site");
  } catch {
    return false;
  }
}

export async function installWebRuntime(
  app: FastifyInstance,
  basePath: string,
  html: string,
): Promise<string> {
  const assets = path.resolve(__dirname, "../../docker/browser");
  for (const [file, type] of [
    ["runtime.js", "text/javascript"],
    ["runtime.css", "text/css"],
  ] as const) {
    const body = await fs.readFile(path.join(assets, file), "utf8");
    app.get(
      pathAtBase(basePath, `__backend/${file}`),
      async (_request, reply) =>
        reply
          .header("Cache-Control", "no-cache")
          .type(`${type}; charset=utf-8`)
          .send(body),
    );
  }
  if (process.env.CODEX_WEB_AUTH_ENABLED === "1") {
    // Register actions before Desktop can render and memoize its profile menu.
    html = html.replace(
      "</head>",
      `<script src="${pathAtBase(basePath, "__auth/menu.js")}"></script></head>`,
    );
  }
  // The Nix launcher translates its legacy socket variable in the child.
  // Enable managed startup in the parent only when that helper is selected.
  const endpoint = path.basename(process.env.CODEX_CLI_PATH ?? "") === "codex_remote_proxy" &&
    process.env.CODEX_UNIX_SOCKET
    ? `unix://${process.env.CODEX_UNIX_SOCKET}`
    : process.env.CODEX_APP_SERVER_URL;
  const enabled = Boolean(endpoint);
  const terminateOnExhaustion =
    process.env.CODEX_APP_SERVER_RECONNECT_FAILURE_ACTION?.trim() === "terminate-parent";
  let pairingInProgress = false;
  app.post(
    pathAtBase(basePath, "__backend/remote-pairing"),
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!sameOrigin(request.headers)) {
        return reply.code(403).send({ error: "Same-origin request required" });
      }
      if (!endpoint?.startsWith("unix:///")) {
        return reply
          .code(503)
          .send({ error: "Unix app-server socket unavailable" });
      }
      if (pairingInProgress) {
        return reply.code(429).send({ error: "Pairing already in progress" });
      }
      pairingInProgress = true;
      try {
        return await startRemotePairing(endpoint);
      } catch {
        // App-server error messages may contain sensitive account details.
        console.error("[remote-pairing] app-server request failed");
        return reply
          .code(502)
          .send({ error: "App-server could not start pairing" });
      } finally {
        pairingInProgress = false;
      }
    },
  );
  let status: Status = { phase: "backend-ready", updatedAt: Date.now() };
  const history: Status[] = [status];
  const streams = new Set<ServerResponse>();
  const snapshot = () => ({
    // Healthy native sessions have no relay to report. Only surface a
    // pending sign-in or a terminal startup error in that mode.
    enabled: enabled || status.phase === "startup-login" || status.phase === "failed",
    backendReady: true,
    ...status,
    serverTime: Date.now(),
    history,
  });
  const send = (stream: ServerResponse) => {
    // Slow/disconnected clients reconnect and receive a fresh snapshot.
    if (!stream.write(`data: ${JSON.stringify(snapshot())}\n\n`)) stream.end();
  };
  const publish = (next: Status) => {
    status = next;
    if (history.at(-1)?.phase === next.phase)
      history[history.length - 1] = next;
    else history.push(next);
    if (history.length > 8) history.shift();
    for (const stream of streams) send(stream);
  };
  app.get(pathAtBase(basePath, "__backend/status"), async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send(snapshot()),
  );
  app.get(pathAtBase(basePath, "__backend/status/events"), (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    streams.add(reply.raw);
    send(reply.raw);
    reply.raw.on("close", () => streams.delete(reply.raw));
  });
  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.write(": heartbeat\n\n");
  }, 15_000);
  heartbeat.unref();
  const connections = new Map<net.Socket, Status>();
  let server: net.Server | undefined;
  let address: string | undefined;
  const previousAddress = process.env.CODEX_WEB_STATUS_ADDRESS;
  // The URL contains OAuth state. Keep it out of SSE, history and logs.
  // Desktop validates the destination before handing it to this process.
  let loginUrl: string | undefined;
  const startup = {
    managed: enabled,
    exhausted: false,
    loginAttempted: false,
    signIn(url?: string) {
      loginUrl = url;
      publish({ phase: url ? "startup-login" : "connecting", updatedAt: Date.now() });
    },
    fail(failureKind: StartupFailure = "startup-policy") {
      loginUrl = undefined;
      if (!startup.exhausted)
        publish({ phase: "failed", failureKind, updatedAt: Date.now() });
    },
  };
  globalThis.__codexWebStartup = startup;
  // A user gesture opens a new tab. Apply the same Web session and origin
  // boundary as pairing, without accepting a redirect URL from the browser.
  app.post(pathAtBase(basePath, "__backend/startup-login"), async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    if (!sameOrigin(request.headers)) return reply.code(403).send();
    if (!loginUrl) return reply.code(410).send();
    return reply.redirect(loginUrl, 303);
  });
  if (enabled) {
    const token = randomBytes(32).toString("hex");
    server = net.createServer((socket) => {
      let buffer = "";
      let authenticated = false;
      let startupHelper = false;
      socket.setTimeout(5000, () => socket.destroy());
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          if (newline > 8192) {
            socket.destroy();
            return;
          }
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const value = JSON.parse(line);
            if (!authenticated) {
              if (value.token !== token) {
                socket.destroy();
                return;
              }
              authenticated = true;
              startupHelper = value.startup === true;
              socket.setTimeout(0);
              connections.set(socket, {
                phase: "connecting",
                updatedAt: Date.now(),
              });
              continue;
            }
            if (!phases.has(value.phase)) continue;
            const next: Status = { phase: value.phase, updatedAt: Date.now() };
            for (const key of [
              "attempt",
              "retryAt",
              "completed",
              "total",
              "failedThreads",
            ] as const) {
              if (Number.isSafeInteger(value[key]) && value[key] >= 0)
                next[key] = value[key];
            }
            // Status data is visible to browsers. Admit only method names and
            // numeric codes; never forward RPC parameters or backend messages.
            if (chatMethods.has(value.rpcMethod))
              next.rpcMethod = value.rpcMethod;
            if (Number.isSafeInteger(value.errorCode))
              next.errorCode = value.errorCode;
            if (value.phase === "failed" &&
              (value.failureKind === "retry-exhausted" || value.failureKind === "relay-disconnected" ||
                (startupHelper && value.failureKind === "startup-policy")))
              next.failureKind = value.failureKind;
            if (next.failureKind === "retry-exhausted") {
              // Only an authenticated, explicit exhaustion report can end
              // the backend. The chat relay runs below a utility process, so
              // signalling its parent would leave Docker's service running.
              if (terminateOnExhaustion) {
                console.error("[web-runtime] App-server retries exhausted, stopping Web backend");
                process.exit(143);
              }
              if (startupHelper) startup.exhausted = true;
            }
            connections.set(socket, next);
            // If multiple managed proxies exist, never hide one still waiting.
            const waiting = [...connections.values()].find(
              (item) => item.phase !== "ready",
            );
            publish(waiting ?? next);
          } catch {
            /* Ignore malformed status data, never app-server RPC. */
          }
        }
        if (buffer.length > 8192) socket.destroy();
      });
      socket.on("close", () => {
        const last = connections.get(socket);
        connections.delete(socket);
        // A short-lived policy helper can exit normally or be closed by
        // Desktop as soon as its answer arrives. Keep the last startup state
        // until the chat relay takes over, without inventing a disconnect.
        if (startupHelper && connections.size === 0) return;
        if (last)
          publish(
            [...connections.values()].find((item) => item.phase !== "ready") ??
              [...connections.values()].at(-1) ?? (last.phase === "failed" ? last : {
                phase: "failed",
                // A closed side channel says only that its relay disappeared;
                // it does not establish that the CLI exhausted retries.
                failureKind: "relay-disconnected",
                updatedAt: Date.now(),
              }),
          );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => {
        server!.off("error", reject);
        resolve();
      });
    });
    address = `${(server.address() as net.AddressInfo).port}:${token}`;
    process.env.CODEX_WEB_STATUS_ADDRESS = address;
  }
  app.addHook("preClose", async () => {
    for (const stream of streams) stream.end();
    streams.clear();
  });
  app.addHook("onClose", async () => {
    if (globalThis.__codexWebStartup === startup) delete globalThis.__codexWebStartup;
    clearInterval(heartbeat);
    for (const stream of streams) stream.end();
    for (const socket of connections.keys()) socket.destroy();
    connections.clear();
    if (server)
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (address && process.env.CODEX_WEB_STATUS_ADDRESS === address) {
      if (previousAddress)
        process.env.CODEX_WEB_STATUS_ADDRESS = previousAddress;
      else delete process.env.CODEX_WEB_STATUS_ADDRESS;
    }
  });
  // Absolute paths survive direct navigation to nested routes. The base path
  // has already been validated; HTML-escape it as it may contain ampersands.
  const prefix = basePath
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return html.replace(
    "</head>",
    `<link rel="stylesheet" href="${prefix}__backend/runtime.css" />\n<script defer src="${prefix}__backend/runtime.js"></script>\n</head>`,
  );
}
