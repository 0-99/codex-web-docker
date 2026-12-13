import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { childProcess, until } from "./support.mjs";

// A standalone proxy test cannot detect Desktop killing the helper at 30 s.
// Use the real bootstrap and reject only the local WebSocket handshake.
for (const action of ["exit", "terminate-parent"]) {
  test(
    `Desktop preserves the startup retry budget with ${action}`,
    {
      timeout: 60000,
    },
    async (t) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "web-retry-"));
      const attempts = [];
      const endpoint = net.createServer((socket) => {
        attempts.push(Date.now());
        socket.destroy();
      });
      endpoint.listen(0, "127.0.0.1");
      await once(endpoint, "listening");
      const reservation = net.createServer();
      reservation.listen(0, "127.0.0.1");
      await once(reservation, "listening");
      const port = reservation.address().port;
      await new Promise((resolve) => reservation.close(resolve));
      const proxy = path.join(home, "relay.mjs");
      const module = new URL(
        "../../docker/codex-app-server-proxy.mjs",
        import.meta.url,
      );
      await fs.writeFile(
        proxy,
        `#!/usr/bin/env node\nimport ${JSON.stringify(module.href)};\n`,
        { mode: 0o755 },
      );
      const terminate = action === "terminate-parent";
      const wait = terminate ? 32000 : 1000;
      const backend = childProcess(
        process.execPath,
        ["src/server/main.js", "--host", "127.0.0.1", "--port", String(port)],
        {
          HOME: home,
          CODEX_HOME: path.join(home, "cli"),
          CODEX_WEB_USER_DATA_DIR: path.join(home, "web"),
          CODEX_CLI_PATH: proxy,
          CODEX_APP_SERVER_URL: `ws://127.0.0.1:${endpoint.address().port}`,
          CODEX_APP_SERVER_RETRY_MAX_ATTEMPTS: "1",
          CODEX_APP_SERVER_RETRY_DELAYS_MS: String(wait),
          CODEX_APP_SERVER_RECONNECT_FAILURE_ACTION: action,
        },
      );
      t.after(async () => {
        await backend.stop();
        endpoint.close();
        await fs.rm(home, { recursive: true, force: true });
      });
      const snapshot = async () => {
        if (backend.child.exitCode !== null) assert.fail(backend.log());
        try {
          return await (
            await fetch(`http://127.0.0.1:${port}/__backend/status`)
          ).json();
        } catch {
          return null;
        }
      };
      await until(async () => {
        const current = await snapshot();
        if (current?.phase !== "retry-wait") return false;
        assert.equal(current.attempt, 1);
        assert.ok(current.retryAt >= attempts[0] + wait - 50);
        return true;
      }, "startup retry countdown");
      if (terminate) {
        const [code] = await once(backend.child, "exit");
        assert.equal(code, 143, backend.log());
      } else {
        await until(
          async () => (await snapshot())?.failureKind === "retry-exhausted",
          "terminal status",
        );
        // A fallback helper or a headless Retry click would open another socket.
        await delay(1500);
        assert.equal((await snapshot()).failureKind, "retry-exhausted");
      }
      assert.equal(attempts.length, 2, backend.log());
      assert.ok(attempts[1] - attempts[0] >= wait - 50);
    },
  );
}
