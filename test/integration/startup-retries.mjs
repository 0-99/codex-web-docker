import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { childProcess, until } from "./support.mjs";

async function start(t, endpoint, action, wait, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "web-retry-"));

  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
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
  t.after(() => endpoint.close());
  return startBackend(t, home, {
    CODEX_CLI_PATH: proxy,
    CODEX_APP_SERVER_URL: `ws://127.0.0.1:${endpoint.address().port}`,
    CODEX_APP_SERVER_RETRY_MAX_ATTEMPTS: "1",
    CODEX_APP_SERVER_RETRY_DELAYS_MS: String(wait),
    CODEX_APP_SERVER_RECONNECT_FAILURE_ACTION: action,
    ...options,
  });
}

async function startBackend(t, home, options) {
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const backend = childProcess(
    process.execPath,
    ["src/server/main.js", "--host", "127.0.0.1", "--port", String(port)],
    {
      HOME: home,
      CODEX_HOME: path.join(home, "cli"),
      CODEX_WEB_USER_DATA_DIR: path.join(home, "web"),
      ...options,
    },
  );
  t.after(async () => {
    await backend.stop();
    await fs.rm(home, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}/__backend/`;
  const snapshot = async () => {
    if (backend.child.exitCode !== null) assert.fail(backend.log());
    try {
      return await (await fetch(base + "status")).json();
    } catch {
      return null;
    }
  };
  return { backend, snapshot, base };
}

// Use the native stdio protocol without a proxy or a managed retry budget.
// A rejected configuration used to reopen the headless dialog in a tight loop.
for (const [kind, expected] of [
  ["permanent", 1],
  ["transient", 3],
]) {
  const error =
    kind === "permanent"
      ? { code: -32602, message: "Invalid configuration" }
      : {
          code: -32603,
          message: "Timeout",
          data: { reason: "cloudRequirements", errorCode: "Timeout" },
        };
  test(
    `Desktop bounds native helper launches for ${kind} policy failures`,
    {
      timeout: 15000,
    },
    async (t) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "web-native-"));
      const cli = path.join(home, "codex");
      const calls = path.join(home, "calls");
      await fs.writeFile(
        cli,
        `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, "x");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ id, error: ${JSON.stringify(error)} }));
});
`,
        { mode: 0o755 },
      );
      const { snapshot } = await startBackend(t, home, {
        CODEX_CLI_PATH: cli,
        CODEX_APP_SERVER_URL: "",
      });
      await until(async () => {
        const state = await snapshot();
        if (state?.failureKind === "startup-policy") return true;
        const attempts = await fs.readFile(calls, "utf8").catch(() => "");
        assert.ok(attempts.length <= expected, "native helper relaunched");
        return false;
      }, "native policy failure");
      await delay(500);
      const state = await snapshot();
      assert.equal(state.enabled, true);
      assert.equal(state.failureKind, "startup-policy");
      assert.equal(await fs.readFile(calls, "utf8"), "x".repeat(expected));
    },
  );
}

// A standalone proxy test cannot detect Desktop killing the helper at 30 s.
// Use the real bootstrap and reject only the local WebSocket handshake.
for (const action of ["exit", "terminate-parent"]) {
  test(
    `Desktop preserves the startup retry budget with ${action}`,
    {
      timeout: 60000,
    },
    async (t) => {
      const attempts = [];
      const endpoint = net.createServer((socket) => {
        attempts.push(Date.now());
        socket.destroy();
      });
      const terminate = action === "terminate-parent";
      const wait = terminate ? 32000 : 1000;
      const { backend, snapshot } = await start(t, endpoint, action, wait);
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

// The policy helper is a direct child, but Desktop launches the chat relay
// inside app-server-host. Only the full process tree tests the Docker exit.
for (const action of ["exit", "terminate-parent"]) {
  test(
    `Desktop honors ${action} after losing an established chat connection`,
    {
      timeout: 20000,
    },
    async (t) => {
      const server = http.createServer();
      const endpoint = new WebSocketServer({ server });
      const connections = [];
      let chatPolicyRead = false;
      t.after(() => {
        for (const ws of endpoint.clients) ws.terminate();
        endpoint.close();
      });
      endpoint.on("connection", (ws) => {
        connections.push(ws);
        if (connections.length > 2) return ws.terminate();
        ws.on("message", (raw) => {
          const { id, method } = JSON.parse(String(raw));
          if (id == null) return;
          // The relay reports ready before Desktop checks policy again.
          // Drop the socket during this read to exercise the error dialog.
          if (ws === connections[1] && method === "configRequirements/read") {
            chatPolicyRead = true;
            return;
          }
          const result =
            method === "initialize"
              ? { userAgent: "codex_desktop/0.175.0" }
              : { requirements: null };
          ws.send(JSON.stringify({ id, result }));
        });
      });
      const { backend, snapshot } = await start(t, server, action, 750);
      await until(
        async () => (await snapshot())?.phase === "ready",
        "chat ready",
      );
      assert.equal(connections.length, 2);
      await until(() => chatPolicyRead, "chat policy request");
      connections[1].terminate();
      await until(
        async () => (await snapshot())?.phase === "retry-wait",
        "chat retry",
      );
      if (action === "exit") {
        await until(
          async () => (await snapshot())?.history.some(
            (state) => state.failureKind === "retry-exhausted",
          ),
          "chat proxy exhaustion",
        );
        // Desktop can request another relay for subsequent work. The Web
        // process must survive the first relay's exit and keep serving HTTP.
        await delay(500);
        assert.equal((await snapshot()).backendReady, true);
      } else {
        await until(
          () => backend.child.exitCode !== null,
          "Web backend exit",
          5000,
        );
        assert.equal(backend.child.exitCode, 143, backend.log());
        assert.equal(connections.length, 3);
      }
    },
  );
}

// These faults occur after initialize. Exercise Desktop as well as the proxy:
// testing the helper alone cannot detect an automatic second helper.
async function policyServer(t, action, handle) {
  const server = http.createServer();
  const endpoint = new WebSocketServer({ server });
  t.after(() => {
    for (const ws of endpoint.clients) ws.terminate();
    endpoint.close();
  });
  const methods = [];
  let connections = 0;
  endpoint.on("connection", () => connections++);
  endpoint.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const { id, method } = JSON.parse(String(raw));
      if (method === "initialize") {
        ws.send(
          JSON.stringify({
            id,
            result: { userAgent: "codex_desktop/0.175.0" },
          }),
        );
      } else if (method !== "initialized") {
        methods.push(method);
        handle(ws, id, method);
      }
    }),
  );
  const backend = await start(t, server, action, 500, {
    CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "500",
    CODEX_APP_SERVER_MAX_PAYLOAD: "512",
  });
  return { ...backend, methods, connectionCount: () => connections };
}

test(
  "a valid restricted network policy stops Desktop before chat without relaunching",
  { timeout: 20000 },
  async (t) => {
    const { snapshot, methods, connectionCount } = await policyServer(
      t,
      "terminate-parent",
      (ws, id) => {
        const network = { enabled: true, domains: { "example.org": "allow" } };
        ws.send(JSON.stringify({
          id,
          result: { requirements: { application: { network } } },
        }));
      },
    );
    await until(
      async () => (await snapshot())?.failureKind === "restricted-network",
      "visible network policy error",
    );
    // The short-lived policy helper disconnects after the reply. Its exit
    // must not replace the error or trigger another connection.
    await delay(800);
    const state = await snapshot();
    assert.equal(state.enabled, true);
    assert.equal(state.phase, "failed");
    assert.equal(state.failureKind, "restricted-network");
    assert.equal(connectionCount(), 1);
    assert.deepEqual(methods, ["configRequirements/read"]);
  },
);

for (const fault of ["timeout", "temporary", "oversized", "rejected", "null"]) {
  test(
    `Desktop bounds startup policy failure: ${fault}`,
    { timeout: 20000 },
    async (t) => {
      const action = fault === "timeout" ? "terminate-parent" : "exit";
      const { backend, snapshot, methods } = await policyServer(
        t,
        action,
        (ws, id) => {
          if (fault === "timeout") return;
          // JSON null is a broken frame. A valid policy with requirements:
          // null, on the other hand, must still allow Desktop to launch.
          if (fault === "null") return ws.send("null");
          ws.send(
            JSON.stringify(
              fault === "oversized"
                ? { id, result: { requirements: { value: "x".repeat(1024) } } }
                : {
                    id,
                    error: {
                      code: fault === "temporary" ? -32603 : -32602,
                      message: "fixture",
                    },
                  },
            ),
          );
        },
      );
      const retry = fault === "timeout" || fault === "temporary";
      if (retry)
        await until(
          async () => (await snapshot())?.phase === "retry-wait",
          "policy countdown",
        );
      if (action === "terminate-parent") {
        assert.equal(
          (await once(backend.child, "exit"))[0],
          143,
          backend.log(),
        );
      } else {
        const expected = retry ? "retry-exhausted" : "startup-policy";
        await until(
          async () => (await snapshot())?.failureKind === expected,
          "terminal policy failure",
        );
        await delay(800);
        assert.equal((await snapshot()).failureKind, expected);
      }
      assert.deepEqual(
        methods,
        Array(retry ? 2 : 1).fill("configRequirements/read"),
      );
    },
  );
}

test(
  "Desktop exposes a pending gateway login only on request and never replays it",
  { timeout: 20000 },
  async (t) => {
    const authUrl = "https://example.invalid/login?state=private-fixture";
    let finish;
    const { base, snapshot, methods } = await policyServer(
      t,
      "exit",
      (ws, id, method) => {
        if (method === "configRequirements/read") {
          ws.send(
            JSON.stringify({
              id,
              error: {
                code: -32603,
                message: "sign in",
                data: {
                  reason: "configServer",
                  errorCode: "Auth",
                  action: "configServerLogin",
                },
              },
            }),
          );
        } else if (method === "account/gatewayOAuth/login") {
          finish = () =>
            ws.send(JSON.stringify({ id, result: { prompt: null } }));
          ws.send(
            JSON.stringify({
              method: "account/gatewayOAuth/changed",
              params: {
                target: { kind: "configServer" },
                status: "started",
                authUrl,
              },
            }),
          );
        } else ws.send(JSON.stringify({ id, result: {} }));
      },
    );
    await until(
      async () => (await snapshot())?.phase === "startup-login",
      "sign-in prompt",
    );
    assert.doesNotMatch(JSON.stringify(await snapshot()), /private-fixture/);
    const open = (origin) =>
      fetch(base + "startup-login", {
        method: "POST",
        headers: { origin },
        redirect: "manual",
      });
    assert.equal((await open("https://other.invalid")).status, 403);
    const origin = new URL(base).origin;
    const link = await open(origin);
    assert.equal(link.status, 303);
    assert.equal(link.headers.get("location"), authUrl);
    assert.equal(link.headers.get("cache-control"), "no-store");
    // A second challenge after completing login must not reopen the dialog.
    finish();
    await until(
      async () => (await snapshot())?.failureKind === "startup-policy",
      "terminal challenge",
    );
    assert.equal((await open(origin)).status, 410);
    assert.deepEqual(methods, [
      "configRequirements/read",
      "account/gatewayOAuth/login",
      "configRequirements/read",
    ]);
  },
);
