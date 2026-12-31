import net from "node:net";

// Chat and Local Work use independent connections to the same configured CLI.
export function appServerConnection(fail) {
  const configuredUrl = process.env.CODEX_APP_SERVER_URL?.trim();
  if (!configuredUrl) {
    fail("CODEX_APP_SERVER_URL must be set");
  }

  if (configuredUrl.startsWith("unix://")) {
    const socketPath = configuredUrl.slice("unix://".length);
    if (!socketPath.startsWith("/")) {
      fail("a unix:// endpoint must contain an absolute socket path");
    }
    return {
      options: {
        createConnection: () => net.createConnection(socketPath),
      },
      url: "ws://localhost/rpc",
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(configuredUrl);
  } catch {
    fail("CODEX_APP_SERVER_URL is not a valid URL");
  }

  if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") {
    fail("CODEX_APP_SERVER_URL must use unix://, ws://, or wss://");
  }
  return { options: {}, url: configuredUrl };
}
