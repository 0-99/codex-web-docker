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
      if (!startup) return socket.end();
      // On exhaustion Desktop must see the final state before it observes
      // EOF and tries its fallback helper. Wait for the backend to close its
      // half of the stream, but never block shutdown on a missing reporter.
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
