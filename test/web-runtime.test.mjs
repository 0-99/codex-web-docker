import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import runtime from "../src/server/web-runtime.js";
import { createStatusReporter } from "../docker/proxy-status.mjs";

async function start(t, enabled = true) {
  const previous = process.env.CODEX_APP_SERVER_URL;
  if (enabled) process.env.CODEX_APP_SERVER_URL = "ws://127.0.0.1:9";
  else delete process.env.CODEX_APP_SERVER_URL;
  const app = Fastify();
  t.after(async () => {
    await app.close();
    if (previous) process.env.CODEX_APP_SERVER_URL = previous;
    else delete process.env.CODEX_APP_SERVER_URL;
  });
  const html = await runtime.installWebRuntime(
    app,
    "/nested/app/",
    "<html><head></head><body></body></html>",
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${app.server.address().port}/nested/app/`;
  return {
    app,
    html,
    base,
    snapshot: async () => (await fetch(base + "__backend/status")).json(),
  };
}
async function waitFor(snapshot, phase) {
  for (let i = 0; i < 100; i++) {
    const value = await snapshot();
    if (value.phase === phase) return value;
    await delay(10);
  }
  assert.fail(`status ${phase} was not received`);
}

test("reports backend readiness and serves fork assets beneath the configured base path", async (t) => {
  const f = await start(t);
  assert.match(f.html, /src="\/nested\/app\/__backend\/runtime.js"/);
  assert.equal((await f.snapshot()).phase, "backend-ready");
  const js = await fetch(f.base + "__backend/runtime.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type"), /javascript/);
  assert.equal((await fetch(f.base + "__backend/runtime.css")).status, 200);
  assert.equal((await fetch(new URL("/__backend/status", f.base))).status, 404);
});

test(
  "private proxy events update JSON and SSE snapshots with a retry deadline",
  { timeout: 5000 },
  async (t) => {
    const f = await start(t);
    const events = await fetch(f.base + "__backend/status/events");
    const reader = events.body.getReader();
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /backend-ready/,
    );
    const reporter = createStatusReporter();
    t.after(() => reporter.close());
    const deadline = Date.now() + 30000;
    reporter.update("retry-wait", {
      attempt: 2,
      retryAt: deadline,
      secret: "must not be exposed",
    });
    const snapshot = await waitFor(f.snapshot, "retry-wait");
    assert.equal(snapshot.retryAt, deadline);
    assert.equal(snapshot.secret, undefined);
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /retry-wait/,
    );
    reporter.update("connected");
    reporter.update("resuming", { completed: 0, total: 2 });
    await waitFor(f.snapshot, "resuming");
    reporter.update("rpc-waiting", {
      rpcMethod: "thread/start",
      secret: "must not be exposed",
    });
    const waiting = await waitFor(f.snapshot, "rpc-waiting");
    assert.equal(waiting.rpcMethod, "thread/start");
    assert.equal(waiting.secret, undefined);
    reporter.update("rpc-error", {
      rpcMethod: "turn/start",
      errorCode: -32603,
      errorMessage: "must not be exposed",
    });
    const failed = await waitFor(f.snapshot, "rpc-error");
    assert.equal(failed.rpcMethod, "turn/start");
    assert.equal(failed.errorCode, -32603);
    assert.equal(failed.errorMessage, undefined);
    reporter.update("ready");
    const ready = await waitFor(f.snapshot, "ready");
    assert.ok(ready.history.some((item) => item.phase === "resuming"));
    reporter.close();
    assert.equal((await waitFor(f.snapshot, "failed")).failureKind, "relay-disconnected");
    await reader.cancel();
  },
);

test("retry exhaustion is distinct from a disconnected relay and cannot expose arbitrary details", async (t) => {
  const f = await start(t);
  const reporter = createStatusReporter();
  t.after(() => reporter.close());
  reporter.update("failed", { failureKind: "retry-exhausted", errorMessage: "secret" });
  const failed = await waitFor(f.snapshot, "failed");
  assert.equal(failed.failureKind, "retry-exhausted");
  assert.equal(failed.errorMessage, undefined);
  reporter.close();
  await delay(30);
  assert.equal((await f.snapshot()).failureKind, "retry-exhausted");
});

test(
  "status streams do not prevent graceful backend shutdown",
  { timeout: 3000 },
  async (t) => {
    const f = await start(t);
    const response = await fetch(f.base + "__backend/status/events");
    const reader = response.body.getReader();
    await reader.read();
    await f.app.close();
    assert.equal((await reader.read()).done, true);
  },
);

test("status UI is disabled for native mode without an external app-server", async (t) => {
  const f = await start(t, false);
  assert.equal((await f.snapshot()).enabled, false);
});

test("closing a proxy cannot hide another proxy that is still waiting", async (t) => {
  const f = await start(t);
  const waiting = createStatusReporter();
  const ready = createStatusReporter();
  const closing = createStatusReporter();
  t.after(() => {
    waiting.close();
    ready.close();
    closing.close();
  });
  waiting.update("retry-wait", { retryAt: Date.now() + 30000 });
  await waitFor(f.snapshot, "retry-wait");
  ready.update("ready");
  closing.update("ready");
  await delay(30);
  closing.close();
  await delay(30);
  assert.equal((await f.snapshot()).phase, "retry-wait");
  waiting.update("ready");
  await waitFor(f.snapshot, "ready");
});

test("unauthenticated reporters cannot change backend status", async (t) => {
  const f = await start(t);
  const [port] = process.env.CODEX_WEB_STATUS_ADDRESS.split(":");
  const socket = net.createConnection({
    host: "127.0.0.1",
    port: Number(port),
  });
  await once(socket, "connect");
  socket.write('{"token":"wrong"}\n{"phase":"ready"}\n');
  await once(socket, "close");
  assert.equal((await f.snapshot()).phase, "backend-ready");
});

test("malformed or oversized local status messages cannot corrupt the public snapshot", async (t) => {
  const f = await start(t);
  const [port, token] = process.env.CODEX_WEB_STATUS_ADDRESS.split(":");
  const socket = net.createConnection({
    host: "127.0.0.1",
    port: Number(port),
  });
  await once(socket, "connect");
  socket.write(JSON.stringify({ token }) + "\n");
  await delay(10);
  socket.write('not json\n{"phase":"invalid"}\n');
  socket.write("x".repeat(9000));
  await once(socket, "close");
  assert.equal((await f.snapshot()).phase, "failed");
});

test("startup hands the panel to the chat relay without a disconnect or premature ready", async (t) => {
  const f = await start(t);
  const helper = createStatusReporter(undefined, { startup: true });
  helper.update("retry-wait", { attempt: 1, retryAt: Date.now() + 1000 });
  await waitFor(f.snapshot, "retry-wait");
  helper.update("connecting", { attempt: 1 });
  await helper.close();
  const connecting = await waitFor(f.snapshot, "connecting");
  assert.ok(!connecting.history.some(({ phase }) => phase === "ready" || phase === "failed"));
  const relay = createStatusReporter();
  t.after(() => relay.close());
  relay.update("ready");
  const ready = await waitFor(f.snapshot, "ready");
  assert.ok(!ready.history.some(({ phase }) => phase === "failed"));
});

test("the Nix socket enables managed startup only with its proxy", async (t) => {
  for (const [command, enabled] of [["codex", false], ["codex_remote_proxy", true]]) {
    await t.test(command, async (t) => {
      const previousCli = process.env.CODEX_CLI_PATH;
      const previousSocket = process.env.CODEX_UNIX_SOCKET;
      t.after(() => {
        if (previousCli === undefined) delete process.env.CODEX_CLI_PATH;
        else process.env.CODEX_CLI_PATH = previousCli;
        if (previousSocket === undefined) delete process.env.CODEX_UNIX_SOCKET;
        else process.env.CODEX_UNIX_SOCKET = previousSocket;
      });
      process.env.CODEX_UNIX_SOCKET = "/tmp/codex.sock";
      process.env.CODEX_CLI_PATH = "/bin/" + command;
      const runtime = await start(t, false);
      assert.equal((await runtime.snapshot()).enabled, enabled);
    });
  }
});
