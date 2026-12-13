import net from "node:net";

// A private, local side channel: stdout remains exclusively app-server JSONL.
export function createStatusReporter(
  address = process.env.CODEX_WEB_STATUS_ADDRESS,
  { startup = false } = {},
) {
  if (!address) return { update() {}, close() {} };
  let latest;
  const [port, token] = address.split(":");
  const socket = net.createConnection({
    host: "127.0.0.1",
    port: Number(port),
  });
  socket.unref();
  socket.on("error", () => {}); // Status reporting must never break RPC transport.
  socket.on("connect", () => {
    socket.write(JSON.stringify(startup ? { token, startup } : { token }) + "\n");
    if (latest) socket.write(JSON.stringify(latest) + "\n");
  });
  return {
    update(phase, details = {}) {
      latest = { phase, ...details };
      if (!socket.connecting && !socket.destroyed)
        socket.write(JSON.stringify(latest) + "\n");
    },
    close() {
      // Even a short-lived chat relay must deliver exhaustion before exiting.
      // Keep the event loop alive until the backend closes its half of the
      // stream, but never block shutdown on an unavailable reporter.
      if (!startup && latest?.failureKind !== "retry-exhausted") return socket.end();
      if (socket.destroyed) return;
      return new Promise((resolve) => {
        const timer = setTimeout(() => socket.destroy(), 1000);
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        if (socket.connecting) socket.once("connect", () => socket.end());
        else socket.end();
      });
    },
  };
}
