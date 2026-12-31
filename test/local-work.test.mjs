import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { WebSocketServer } from "ws";

const helper = "docker/local-work-executor.mjs";
const args = [
  "-c",
  'forced_login_method="chatgpt"',
  "exec-server",
  "--concurrent-requests",
  "32",
  "--remote",
  "https://codex-cloud-environments.chatgpt.com/api",
  "--environment-id",
  "env_test-1",
];

test("Desktop opt-out prevents registration without changing normal startup", async () => {
  const bundle = readFileSync(
    "scratch/asar/.vite/build/early-bootstrap-916-acea3364d7c16253.js",
    "utf8",
  );
  const executor = bundle.indexOf('("tpp-local-executor")');
  assert.ok(executor > 0);
  const from = bundle.indexOf("        start() {", executor);
  const to = bundle.indexOf("        restart() {", from);
  assert.ok(from > 0 && to > from);
  for (const setting of [undefined, "1", "0"]) {
    const { start } = vm.runInNewContext(`({${bundle.slice(from, to)}})`, {
      process: { env: { CODEX_WEB_LOCAL_WORK: setting } },
    });
    const calls = [];
    await start.call({
      state: {},
      connectionObservations: { enable() {} },
      startConnectionObservationTimer() {},
      cancelPendingRestart() {},
      setEnabled(value) {
        calls.push(value);
      },
      async startOnce() {
        calls.push("start");
      },
    });
    assert.deepEqual(calls, setting === "0" ? [false] : ["start"]);
  }
});

test("executor rejects disabled, modified or untrusted invocations before connecting", () => {
  for (const argv of [
    args,
    ["-c", "sandbox_mode=anything", ...args],
    [...args, "--listen", "stdio"],
    args.with(6, "https://example.org/api"),
    args.with(4, "0"),
    args.with(8, "--help"),
    args.with(2, "app-server"),
    args.slice(0, -1),
  ]) {
    const result = spawnSync(process.execPath, [helper, ...argv], {
      env: { CODEX_WEB_LOCAL_WORK: argv === args ? "0" : "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /disabled|unsupported Local Work invocation/);
  }
});

async function session(t, argv = args) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const child = spawn(process.execPath, [helper, ...argv], {
    env: {
      CODEX_APP_SERVER_URL: `ws://127.0.0.1:${server.address().port}`,
      WEB_ONLY_SECRET: "must not cross the connection",
    },
  });
  const exit = once(child, "close");
  t.after(() => {
    child.kill();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const [socket] = await once(server, "connection");
  const messages = [];
  const send = (payload) => socket.send(JSON.stringify(payload));
  const spawned = new Promise((resolve) => {
    socket.on("message", (data) => {
      const request = JSON.parse(data);
      messages.push(request);
      if (request.method === "initialize") send({ id: request.id, result: {} });
      if (request.method === "process/spawn") resolve(request);
    });
  });
  const request = await spawned;
  return { child, socket, send, messages, request, exit };
}

test(
  "Local Work uses a dedicated CLI session and preserves output and exit status",
  { timeout: 5000 },
  async (t) => {
    const argv = ["-c", "features.statsig_gates=true", ...args];
    const { child, send, messages, request, exit } = await session(t, argv);
    assert.deepEqual(
      messages.map((m) => m.method),
      ["initialize", "initialized", "process/spawn"],
    );
    assert.equal(messages[0].params.capabilities.experimentalApi, true);
    const { processHandle, command, env, cwd, timeoutMs } = request.params;
    assert.deepEqual(command, ["/usr/local/bin/codex", ...argv]);
    assert.equal(cwd, "/workspace");
    assert.equal(timeoutMs, null);
    assert.equal(env.CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE, "true");
    assert.ok(!JSON.stringify(messages).includes("must not cross"));
    let out = "",
      err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    send({ id: request.id, result: {} });
    for (const stream of ["stdout", "stderr"]) {
      send({
        method: "process/outputDelta",
        params: {
          processHandle,
          stream,
          deltaBase64: Buffer.from(stream).toString("base64"),
        },
      });
    }
    send({ method: "process/exited", params: { processHandle, exitCode: 17 } });
    assert.equal((await exit)[0], 17);
    assert.equal(out, "stdout");
    assert.equal(err, "stderr");
  },
);

test(
  "Desktop shutdown terminates only its registered executor",
  { timeout: 5000 },
  async (t) => {
    const { child, socket, send, request, exit } = await session(t);
    const { processHandle } = request.params;
    send({ id: request.id, result: {} });
    // Wait for a forwarded byte so shutdown cannot race the spawn acknowledgement.
    send({
      method: "process/outputDelta",
      params: { processHandle, stream: "stdout", deltaBase64: "YQ==" },
    });
    await once(child.stdout, "data");
    const kill = once(socket, "message");
    child.stdin.end();
    const message = JSON.parse((await kill)[0]);
    assert.equal(message.method, "process/kill");
    assert.deepEqual(message.params, { processHandle });
    send({ method: "process/exited", params: { processHandle, exitCode: 0 } });
    assert.equal((await exit)[0], 0);
  },
);

test(
  "lost spawn acknowledgement is not replayed",
  { timeout: 5000 },
  async (t) => {
    const { socket, exit, messages } = await session(t);
    socket.terminate();
    assert.equal((await exit)[0], 1);
    assert.equal(
      messages.filter((m) => m.method === "process/spawn").length,
      1,
    );
  },
);
