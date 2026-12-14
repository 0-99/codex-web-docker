import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const proxyPath = path.join(
  repositoryRoot,
  "docker",
  "codex-app-server-proxy.mjs",
);

function echoConnections(server) {
  const connections = new Set();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("message", (data) => {
      const message = data.toString();
      const parsedMessage = JSON.parse(message);
      if (parsedMessage.method === "initialize") {
        socket.send(JSON.stringify({ id: parsedMessage.id, result: {} }));
        return;
      }
      if (parsedMessage.method !== "initialized") socket.send(message);
    });
  });
  return connections;
}

function capture(stream) {
  let output = "";
  const waiters = new Set();

  stream.on("data", (chunk) => {
    output += chunk.toString();
    for (const waiter of waiters) {
      if (waiter.pattern.test(output)) {
        clearTimeout(waiter.timeout);
        waiters.delete(waiter);
        waiter.resolve(output);
      }
    }
  });

  return {
    output: () => output,
    waitFor(pattern, timeoutMs = 2_000) {
      if (pattern.test(output)) {
        return Promise.resolve(output);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          pattern,
          resolve,
          timeout: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error(`timed out waiting for ${pattern}: ${output}`));
          }, timeoutMs),
        };
        waiters.add(waiter);
      });
    },
  };
}

async function unusedPort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.equal(typeof address, "object");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

function spawnProxy(t, endpoint, additionalEnv = {}) {
  const child = spawn(
    process.execPath,
    [proxyPath, "-c", "features.code_mode_host=true", "app-server"],
    {
      env: {
        ...process.env,
        CODEX_APP_SERVER_URL: endpoint,
        ...additionalEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(() => child.kill());
  return child;
}

async function assertBridge(t, endpoint) {
  const child = spawnProxy(t, endpoint);

  const output = readline.createInterface({ input: child.stdout });
  const initializeResponse = once(output, "line");
  child.stdin.write(
    `${JSON.stringify({ id: "init", method: "initialize" })}\n`,
  );
  assert.deepEqual(JSON.parse((await initializeResponse)[0]), {
    id: "init",
    result: {},
  });

  const response = once(output, "line");
  const request = JSON.stringify({ id: 1, method: "thread/list" });
  child.stdin.write(`${request}\n`);
  assert.equal((await response)[0], request);
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
}

test("bridges JSONL stdio to a WebSocket app-server", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  echoConnections(server);
  await once(server, "listening");

  const address = server.address();
  assert.equal(typeof address, "object");
  await assertBridge(t, `ws://127.0.0.1:${address.port}`);
});

test("slow chat RPCs publish a visible waiting state and preserve a failing reply", { timeout: 5000 }, async (t) => {
  const statusMessages = [];
  const statusSockets = new Set();
  const statusServer = net.createServer((socket) => {
    statusSockets.add(socket);
    socket.on("close", () => statusSockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (message.token !== "ci-status") statusMessages.push(message);
      }
    });
  });
  statusServer.listen(0, "127.0.0.1");
  await once(statusServer, "listening");
  t.after(() => {
    for (const socket of statusSockets) socket.destroy();
    return new Promise((resolve) => statusServer.close(resolve));
  });
  const appServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    for (const socket of appServer.clients) socket.terminate();
    return new Promise((resolve) => appServer.close(resolve));
  });
  appServer.on("connection", (socket) => socket.on("message", (data) => {
    const request = JSON.parse(String(data));
    if (request.method === "initialize")
      socket.send(JSON.stringify({ id: request.id, result: {} }));
    else if (request.method === "thread/start")
      setTimeout(() => socket.send(JSON.stringify({ id: request.id, result: {} })), 250);
    else if (request.method === "turn/start") {
      if (request.id === "turn-live") {
        socket.send(JSON.stringify({ id: request.id, result: { turn: { id: "ci-turn" } } }));
        setTimeout(() => socket.send(JSON.stringify({
          method: "turn/completed", params: { turn: { id: "ci-turn", status: "completed" } },
        })), 250);
      } else {
        socket.send(JSON.stringify({ id: request.id, error: { code: -32603, message: "test failure" } }));
      }
    }
  }));
  await once(appServer, "listening");
  const child = spawnProxy(t, `ws://127.0.0.1:${appServer.address().port}`, {
    CODEX_WEB_STATUS_ADDRESS: `${statusServer.address().port}:ci-status`,
    CODEX_APP_SERVER_RPC_SLOW_MS: "20",
  });
  const output = readline.createInterface({ input: child.stdout });
  const initialized = once(output, "line");
  child.stdin.write(JSON.stringify({ id: "init", method: "initialize" }) + "\n");
  await initialized;
  for (let i = 0; i < 100 && !statusMessages.some((m) => m.phase === "ready"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(statusMessages.some((m) => m.phase === "ready"), JSON.stringify(statusMessages));
  const started = once(output, "line");
  child.stdin.write(JSON.stringify({ id: "start", method: "thread/start" }) + "\n");
  for (let i = 0; i < 100 && !statusMessages.some((m) => m.phase === "rpc-waiting"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(statusMessages.some((m) => m.phase === "rpc-waiting" && m.rpcMethod === "thread/start"), JSON.stringify(statusMessages));
  assert.equal(JSON.parse((await started)[0]).id, "start");
  const failed = once(output, "line");
  child.stdin.write(JSON.stringify({ id: "turn", method: "turn/start" }) + "\n");
  assert.equal(JSON.parse((await failed)[0]).error.code, -32603);
  for (let i = 0; i < 100 && !statusMessages.some((m) => m.phase === "rpc-error"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(statusMessages.some((m) => m.phase === "rpc-error" && m.errorCode === -32603));
  const liveStart = once(output, "line");
  child.stdin.write(JSON.stringify({ id: "turn-live", method: "turn/start" }) + "\n");
  assert.equal(JSON.parse((await liveStart)[0]).result.turn.id, "ci-turn");
  for (let i = 0; i < 100 && !statusMessages.some((m) => m.phase === "rpc-waiting" && m.rpcMethod === "turn/start"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(statusMessages.some((m) => m.phase === "rpc-waiting" && m.rpcMethod === "turn/start"));
  for (let i = 0; i < 100 && statusMessages.at(-1)?.phase !== "ready"; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(statusMessages.at(-1)?.phase, "ready");
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("preserves initialize capabilities and account/policy RPCs byte for byte", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  echoConnections(server);
  const seen = [];
  server.on("connection", (socket) =>
    socket.on("message", (data) => seen.push(String(data))),
  );
  await once(server, "listening");
  const child = spawnProxy(t, `ws://127.0.0.1:${server.address().port}`);
  const output = readline.createInterface({ input: child.stdout });
  // Capability negotiation cannot repair a response field absent from this
  // CLI's protocol. Ensure the relay neither drops capabilities nor invents it.
  const messages = [
    {
      id: "init",
      method: "initialize",
      params: {
        clientInfo: { name: "codex_web_ci", version: "1" },
        capabilities: {
          experimentalApi: true,
          explicitGatewayOauth: true,
          extensions: { example: {} },
        },
      },
    },
    { id: "account", method: "account/read", params: { refreshToken: false } },
    { id: "policy", method: "configRequirements/read", params: {} },
  ].map((message) => JSON.stringify(message));
  for (const message of messages) {
    const response = once(output, "line");
    child.stdin.write(message + "\n");
    await response;
  }
  assert.deepEqual(
    seen.filter((raw) => JSON.parse(raw).id),
    messages,
  );
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("forwards a file environment error without inventing an environment or local fallback", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let fileRequest;
  server.on("connection", (socket) => socket.on("message", (data) => {
    const request = JSON.parse(String(data));
    if (request.method === "initialize")
      socket.send(JSON.stringify({ id: request.id, result: {} }));
    else if (request.method === "fs/readFile") {
      fileRequest = request;
      socket.send(JSON.stringify({
        id: request.id,
        error: { code: -32602, message: "fs/readFile requires an environmentId" },
      }));
    } else if (request.method === "thread/list")
      socket.send(JSON.stringify({ id: request.id, result: { data: [] } }));
  }));
  await once(server, "listening");
  const child = spawnProxy(t, `ws://127.0.0.1:${server.address().port}`);
  const output = readline.createInterface({ input: child.stdout });
  const initialized = once(output, "line");
  child.stdin.write(JSON.stringify({ id: "init", method: "initialize" }) + "\n");
  await initialized;
  const fileResponse = once(output, "line");
  child.stdin.write(JSON.stringify({
    id: "file", method: "fs/readFile", params: { path: "/remote/optional.json" },
  }) + "\n");
  assert.deepEqual(JSON.parse((await fileResponse)[0]), {
    id: "file",
    error: { code: -32602, message: "fs/readFile requires an environmentId" },
  });
  assert.deepEqual(fileRequest.params, { path: "/remote/optional.json" });
  const nextResponse = once(output, "line");
  child.stdin.write(JSON.stringify({ id: "threads", method: "thread/list" }) + "\n");
  assert.deepEqual(JSON.parse((await nextResponse)[0]), { id: "threads", result: { data: [] } });
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("does not pass the Desktop-only codex_app override to an external app-server", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  echoConnections(server);
  await once(server, "listening");
  const address = server.address();
  assert.equal(typeof address, "object");
  const child = spawnProxy(t, `ws://127.0.0.1:${address.port}`, {
    CODEX_WEB_DISABLE_INTERNAL_APP_MCP: "1",
  });
  const output = readline.createInterface({ input: child.stdout });
  child.stdin.write(
    `${JSON.stringify({ id: "init", method: "initialize" })}\n`,
  );
  await once(output, "line");

  const request = {
    id: 1,
    method: "thread/start",
    params: {
      cwd: "/workspace",
      config: {
        "mcp_servers.codex_app.transport": "unsupported",
        "mcp_servers.alpha.url": "http://example.invalid/alpha",
        mcp_servers: {
          beta: { url: "http://example.invalid/beta" },
          codex_app: { transport: "unsupported" },
        },
        model_reasoning_effort: "high",
      },
    },
  };
  const response = once(output, "line");
  child.stdin.write(`${JSON.stringify(request)}\n`);
  assert.deepEqual(JSON.parse((await response)[0]), {
    ...request,
    params: {
      ...request.params,
      config: {
        "mcp_servers.alpha.url": "http://example.invalid/alpha",
        mcp_servers: {
          beta: { url: "http://example.invalid/beta" },
        },
        model_reasoning_effort: "high",
      },
    },
  });
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("leaves explicit Desktop MCP overrides intact when filtering is disabled", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  echoConnections(server);
  await once(server, "listening");
  const address = server.address();
  assert.equal(typeof address, "object");
  const child = spawnProxy(t, `ws://127.0.0.1:${address.port}`, {
    CODEX_WEB_DISABLE_INTERNAL_APP_MCP: "0",
  });
  const output = readline.createInterface({ input: child.stdout });
  child.stdin.write(
    `${JSON.stringify({ id: "init", method: "initialize" })}\n`,
  );
  await once(output, "line");
  const request = JSON.stringify({
    id: 1,
    method: "thread/start",
    params: { config: { "mcp_servers.codex_app.transport": "custom" } },
  });
  const response = once(output, "line");
  child.stdin.write(`${request}\n`);
  assert.equal((await response)[0], request);
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("reconnects after the app-server becomes available", async (t) => {
  const port = await unusedPort();
  const child = spawnProxy(t, `ws://127.0.0.1:${port}`, {
    CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "100",
    CODEX_APP_SERVER_RECONNECT_ATTEMPTS: "5",
    CODEX_APP_SERVER_RECONNECT_DELAY_MS: "100",
  });
  const stderr = capture(child.stderr);
  const output = readline.createInterface({ input: child.stdout });
  const initializeResponse = once(output, "line");
  child.stdin.write(
    `${JSON.stringify({ id: "init", method: "initialize" })}\n`,
  );
  await stderr.waitFor(/quick attempt 1\/5/);

  const server = new WebSocketServer({ host: "127.0.0.1", port });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  echoConnections(server);
  await once(server, "listening");

  assert.deepEqual(JSON.parse((await initializeResponse)[0]), {
    id: "init",
    result: {},
  });
  assert.match(
    stderr.output(),
    /app-server connection established after quick attempt 1\/5/,
  );
  const response = once(output, "line");
  const request = JSON.stringify({ id: 2, method: "thread/list" });
  child.stdin.write(`${request}\n`);

  assert.equal((await response)[0], request);
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("reinitializes after an established connection is lost", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const connections = echoConnections(server);
  await once(server, "listening");
  const address = server.address();
  assert.equal(typeof address, "object");

  const child = spawnProxy(t, `ws://127.0.0.1:${address.port}`, {
    CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "100",
    CODEX_APP_SERVER_RECONNECT_ATTEMPTS: "5",
    CODEX_APP_SERVER_RECONNECT_DELAY_MS: "100",
  });
  const stderr = capture(child.stderr);
  const output = readline.createInterface({ input: child.stdout });
  const initializeResponse = once(output, "line");
  child.stdin.write(
    `${JSON.stringify({ id: "init", method: "initialize" })}\n`,
  );
  assert.deepEqual(JSON.parse((await initializeResponse)[0]), {
    id: "init",
    result: {},
  });

  assert.equal(connections.size, 1);
  connections.values().next().value.terminate();
  await stderr.waitFor(/quick attempt 1\/5/);

  const response = once(output, "line");
  const request = JSON.stringify({ id: 3, method: "thread/list" });
  child.stdin.write(`${request}\n`);
  assert.equal((await response)[0], request);
  assert.match(
    stderr.output(),
    /app-server connection restored after quick attempt 1\/5/,
  );

  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("exits after the configured reconnect attempts are exhausted", async (t) => {
  const port = await unusedPort();
  const child = spawnProxy(t, `ws://127.0.0.1:${port}`, {
    CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "100",
    CODEX_APP_SERVER_RECONNECT_ATTEMPTS: "2",
    CODEX_APP_SERVER_RECONNECT_DELAY_MS: "10",
    CODEX_APP_SERVER_RECONNECT_BACKOFF_ATTEMPTS: "0",
  });
  const stderr = capture(child.stderr);

  assert.equal((await once(child, "exit"))[0], 1);
  assert.match(stderr.output(), /quick attempt 1\/2/);
  assert.match(stderr.output(), /quick attempt 2\/2/);
  assert.match(
    stderr.output(),
    /giving up after 2 quick and 0 backoff reconnect attempts/,
  );
});

test("uses an increasing delay for long-term reconnect attempts", async (t) => {
  const port = await unusedPort();
  const child = spawnProxy(t, `ws://127.0.0.1:${port}`, {
    CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "100",
    CODEX_APP_SERVER_RECONNECT_ATTEMPTS: "1",
    CODEX_APP_SERVER_RECONNECT_DELAY_MS: "10",
    CODEX_APP_SERVER_RECONNECT_BACKOFF_ATTEMPTS: "3",
    CODEX_APP_SERVER_RECONNECT_BACKOFF_INITIAL_DELAY_MS: "20",
    CODEX_APP_SERVER_RECONNECT_BACKOFF_INCREMENT_MS: "10",
  });
  const stderr = capture(child.stderr);

  assert.equal((await once(child, "exit"))[0], 1);
  assert.match(stderr.output(), /reconnecting in 10 ms \(quick attempt 1\/1\)/);
  assert.match(
    stderr.output(),
    /reconnecting in 20 ms \(backoff attempt 1\/3\)/,
  );
  assert.match(
    stderr.output(),
    /reconnecting in 30 ms \(backoff attempt 2\/3\)/,
  );
  assert.match(
    stderr.output(),
    /reconnecting in 40 ms \(backoff attempt 3\/3\)/,
  );
  assert.match(
    stderr.output(),
    /giving up after 1 quick and 3 backoff reconnect attempts/,
  );
});

for (const mode of [[], ["--startup-oauth"]]) {
  test(
    `${mode[0] ?? "chat relay"} can terminate its parent after reconnect attempts are exhausted`,
    { timeout: 5000 },
    async (t) => {
      const port = await unusedPort();
      const wrapper = spawn(
        process.execPath,
        [
          "-e",
          `
        const { spawn } = require("node:child_process");
        spawn(process.execPath, [process.argv[1], "app-server", ...process.argv.slice(2)], {
          env: process.env,
          stdio: ["pipe", "ignore", "ignore"],
        });
        setInterval(() => {}, 1_000);
      `,
          proxyPath,
          ...mode,
        ],
        {
          env: {
            ...process.env,
            CODEX_APP_SERVER_URL: `ws://127.0.0.1:${port}`,
            CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "100",
            CODEX_APP_SERVER_RECONNECT_ATTEMPTS: "0",
            CODEX_APP_SERVER_RECONNECT_DELAY_MS: "10",
            CODEX_APP_SERVER_RECONNECT_BACKOFF_ATTEMPTS: "0",
            CODEX_APP_SERVER_RECONNECT_FAILURE_ACTION: "terminate-parent",
          },
          stdio: "ignore",
        },
      );
      t.after(() => wrapper.kill());

      const [exitCode, signal] = await once(wrapper, "exit");
      assert.equal(exitCode, null);
      assert.equal(signal, "SIGTERM");
    },
  );
}

test(
  "unlimited startup retries continue beyond the legacy attempt count",
  { timeout: 5000 },
  async (t) => {
    const port = await unusedPort();
    const child = spawnProxy(t, `ws://127.0.0.1:${port}`, {
      CODEX_APP_SERVER_RETRY_DELAYS_MS: "10",
      CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "100",
    });
    const stderr = capture(child.stderr);
    const output = readline.createInterface({ input: child.stdout });
    const response = once(output, "line");
    child.stdin.write(
      JSON.stringify({ id: "init", method: "initialize" }) + "\n",
    );
    await stderr.waitFor(/\(attempt 20\)/);
    assert.equal(child.exitCode, null);
    const server = new WebSocketServer({ host: "127.0.0.1", port });
    const connections = echoConnections(server);
    t.after(() => {
      for (const socket of connections) socket.terminate();
      server.close();
    });
    assert.equal(JSON.parse((await response)[0]).id, "init");
    child.stdin.end();
    assert.equal((await once(child, "exit"))[0], 0);
  },
);

for (const mode of ["--startup-oauth", "--print-startup-config"]) {
  test(
    `${mode} reads the external policy before the chat connection`,
    { timeout: 5000 },
    async (t) => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      const methods = [];
      const policy = { requirements: { enforceResidency: "us" } };
      const info = { name: "codex_desktop", version: "26.test" };
      server.on("connection", (socket) =>
        socket.on("message", (raw) => {
          const { id, method, params } = JSON.parse(String(raw));
          methods.push(method);
          if (method === "initialize") {
            assert.deepEqual(params.clientInfo, info);
            socket.send(
              JSON.stringify({
                id,
                result: { userAgent: "codex_desktop/0.175.0 (Linux)" },
              }),
            );
          } else if (method === "configRequirements/read") {
            socket.send(JSON.stringify({ id, result: policy }));
          }
        }),
      );
      await once(server, "listening");
      const child = spawn(
        process.execPath,
        [
          proxyPath,
          "-c",
          "example=true",
          "app-server",
          mode,
          "--startup-client-info",
          JSON.stringify(info),
        ],
        {
          env: {
            ...process.env,
            CODEX_APP_SERVER_URL: `ws://127.0.0.1:${server.address().port}`,
          },
        },
      );
      t.after(() => {
        child.kill();
        for (const socket of server.clients) socket.terminate();
        server.close();
      });
      const lines = readline.createInterface({ input: child.stdout });
      const response = once(lines, "line");
      const exit = once(child, "exit");
      if (mode === "--startup-oauth") {
        child.stdin.end('{"id":42,"method":"configRequirements/read"}\n');
      } else {
        child.stdin.end();
      }
      const actual = JSON.parse((await response)[0]);
      const appServerVersion = "0.175.0";
      assert.deepEqual(
        actual,
        mode === "--startup-oauth"
          ? { id: 42, result: { ...policy, appServerVersion } }
          : { appServerVersion, configRequirements: policy },
      );
      assert.deepEqual(methods, [
        "initialize",
        "initialized",
        "configRequirements/read",
      ]);
      assert.equal((await exit)[0], 0);
    },
  );
}

for (const [mode, fault] of [
  ["--startup-oauth", "stalled initialize"],
  ["--startup-oauth", "missing requirements"],
  ["--startup-oauth", "oversized policy"],
  ["--print-startup-config", "oversized policy"],
]) {
  test(
    `${mode} rejects ${fault} without emitting an empty policy`,
    { timeout: 5000 },
    async (t) => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      server.on("connection", (socket) =>
        socket.on("message", (raw) => {
          const { id, method } = JSON.parse(String(raw));
          if (fault === "stalled initialize" || id == null) return;
          const result =
            method === "initialize"
              ? { userAgent: "codex_desktop/1.0" }
              : fault === "oversized policy"
                ? { requirements: { example: "x".repeat(1024) } }
                : {};
          socket.send(JSON.stringify({ id, result }));
        }),
      );
      await once(server, "listening");
      const child = spawn(
        process.execPath,
        [proxyPath, "app-server", mode],
        {
          env: {
            ...process.env,
            CODEX_APP_SERVER_URL: `ws://127.0.0.1:${server.address().port}`,
            CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS: "500",
            // The handshake fits. Only the oversized policy exceeds this limit.
            CODEX_APP_SERVER_MAX_PAYLOAD: "256",
            CODEX_APP_SERVER_RETRY_MAX_ATTEMPTS: "1",
            CODEX_APP_SERVER_RETRY_DELAYS_MS: "10",
          },
        },
      );
      t.after(() => {
        child.kill();
        for (const socket of server.clients) socket.terminate();
        server.close();
      });
      const output = capture(child.stdout);
      child.stdin.end('{"id":42,"method":"configRequirements/read"}\n');
      assert.equal((await once(child, "close"))[0], 1);
      assert.equal(output.output(), "");
    },
  );
}

for (const mode of ["--startup-oauth", "--print-startup-config"]) {
  test(
    `${mode} retries only the initial policy read and preserves its reply`,
    { timeout: 5000 },
    async (t) => {
      let reads = 0;
      const child = await startupFixture(
        t,
        [mode],
        (socket, { id, method }) => {
          assert.equal(method, "configRequirements/read");
          if (++reads === 1) return socket.terminate();
          socket.send(JSON.stringify({ id, result: { requirements: null } }));
        },
      );
      const output = capture(child.stdout);
      const closed = once(child, "close");
      // EOF can arrive before reconnect. The caller must not resubmit its request.
      child.stdin.end('{"id":42,"method":"configRequirements/read"}\n');
      assert.equal((await closed)[0], 0);
      assert.equal(reads, 2);
      const appServerVersion = "1.0";
      assert.deepEqual(
        JSON.parse(output.output()),
        mode === "--startup-oauth"
          ? { id: 42, result: { requirements: null, appServerVersion } }
          : { appServerVersion, configRequirements: { requirements: null } },
      );
    },
  );
}

for (const logout of [false, true]) {
  const operation = logout ? "account/logout" : "account/gatewayOAuth/login";
  test(
    `a lost startup response cannot replay ${operation}`,
    { timeout: 5000 },
    async (t) => {
      const methods = [];
      const child = await startupFixture(
        t,
        logout
          ? ["--print-startup-config", "--startup-sign-out"]
          : ["--startup-oauth"],
        (socket, { id, method }) => {
          methods.push(method);
          if (method === "account/logout")
            socket.send(JSON.stringify({ id, result: {} }));
          else socket.terminate();
        },
      );
      const closed = once(child, "close");
      child.stdin.end(JSON.stringify({ id: 42, method: operation }) + "\n");
      assert.equal((await closed)[0], 1);
      assert.deepEqual(
        methods,
        logout ? [operation, "configRequirements/read"] : [operation],
      );
    },
  );
}

// The helper has one retry shared by both stages. A temporary initialize
// failure followed by a temporary policy failure must not buy another retry.
for (const fault of ["recover", "exhaust", "permanent"]) {
  test(`startup initialize: ${fault}`, { timeout: 5000 }, async (t) => {
    let attempts = 0;
    let reads = 0;
    const temporary = {
      code: -32603,
      message: "Temporary backend error",
      data: { errorCode: "RequestFailed", statusCode: 503 },
    };
    const child = await startupFixture(
      t,
      ["--startup-oauth"],
      (ws, { id, method }) => {
        assert.equal(method, "configRequirements/read");
        reads++;
        // Valid notifications can arrive before the correlated response.
        ws.send(JSON.stringify({ method: "account/updated", params: {} }));
        ws.send(JSON.stringify(fault === "exhaust"
          ? { id, error: temporary }
          : { id, result: { requirements: null } }));
      },
      () => {
        if (++attempts > 1) return;
        return fault === "permanent"
          ? { code: -32602, message: "Invalid client" }
          : temporary;
      },
    );
    const output = capture(child.stdout);
    child.stdin.end('{"id":42,"method":"configRequirements/read"}\n');
    const [code] = await once(child, "close");
    assert.equal(attempts, fault === "permanent" ? 1 : 2);
    assert.equal(reads, fault === "permanent" ? 0 : 1);
    assert.equal(code, fault === "recover" ? 0 : 1);
    if (fault === "recover") {
      assert.deepEqual(JSON.parse(output.output()), {
        id: 42, result: { requirements: null, appServerVersion: "1.0" },
      });
    } else assert.equal(output.output(), "");
  });
}

// A valid JSON value can still be an invalid RPC reply. Count requests to
// distinguish immediate rejection from a timeout followed by another read.
for (const [name, reply] of [
  ["null", () => null],
  ["array", () => []],
  ["missing ID", () => ({ result: { requirements: null } })],
  ["wrong ID", (id) => ({ id: id + 1, result: { requirements: null } })],
  ["ambiguous response", (id) => ({ id, result: { requirements: null }, error: null })],
]) {
  test(`startup rejects ${name} without retry`, { timeout: 5000 }, async (t) => {
    let reads = 0;
    const child = await startupFixture(t, ["--print-startup-config"], (ws, { id }) => {
      reads++;
      ws.send(JSON.stringify(reply(id)));
    });
    const output = capture(child.stdout);
    child.stdin.end();
    assert.equal((await once(child, "close"))[0], 1);
    assert.equal(reads, 1);
    assert.equal(output.output(), "");
  });
}

async function startupFixture(t, args, request, initializeError) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  server.on("connection", (socket) =>
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.method === "initialize") {
        const error = initializeError?.();
        if (error) return socket.send(JSON.stringify({ id: message.id, error }));
        socket.send(
          JSON.stringify({
            id: message.id,
            result: { userAgent: "codex_desktop/1.0" },
          }),
        );
      } else if (message.id != null) request(socket, message);
    }),
  );
  await once(server, "listening");
  const child = spawn(process.execPath, [proxyPath, "app-server", ...args], {
    env: {
      ...process.env,
      CODEX_APP_SERVER_URL: `ws://127.0.0.1:${server.address().port}`,
      CODEX_APP_SERVER_RETRY_MAX_ATTEMPTS: "1",
      CODEX_APP_SERVER_RETRY_DELAYS_MS: "10",
    },
  });
  t.after(() => {
    child.kill();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  return child;
}

test("Nix forwards both startup modes and chat to the same daemon", {
  skip: process.platform === "win32",
  timeout: 5000,
}, async (t) => {
  // Probe the wrapper boundary without depending on Nix or a local CLI.
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "web-wrapper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = path.join(dir, "proxy.mjs");
  await writeFile(probe, `console.log(JSON.stringify([
    process.env.CODEX_APP_SERVER_URL,
    process.env.CODEX_APP_SERVER_MAX_PAYLOAD,
    ...process.argv.slice(2)
  ]));`);
  for (const flags of [[], ["--startup-oauth"], ["--print-startup-config"]]) {
    const args = ["-c", "example=true", "app-server", ...flags];
    const child = spawn("bash", [path.join(repositoryRoot, "scripts/codex_remote_proxy"), ...args], {
      env: {
        PATH: process.env.PATH,
        CODEX_UNIX_SOCKET: "/tmp/example socket",
        CODEX_WEB_PROXY: probe,
        CODEX_BUFFER_SIZE: "12345",
      },
    });
    const output = capture(child.stdout);
    assert.equal((await once(child, "close"))[0], 0);
    assert.deepEqual(JSON.parse(output.output()), ["unix:///tmp/example socket", "12345", ...args]);
  }
});
