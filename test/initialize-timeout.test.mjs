import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

// Verify the pinned Desktop's native waiting behavior. No fork timeout patch
// is needed while the actual local-host factory enables this upstream option.
const bundle = readFileSync(
  "scratch/asar/.vite/build/app-server-host.js",
  "utf8",
);
const main = readFileSync(
  "scratch/asar/.vite/build/early-bootstrap-916-acea3364d7c16253.js",
  "utf8",
);
// Desktop passes the local-host decision across the utility process boundary.
assert.match(
  main,
  /continueWaitingForStdioInitializeTimeout: "local" === t.id/,
);
assert.match(
  main,
  /continueWaitingForStdioInitializeTimeout:\s+e.continueWaitingForStdioInitializeTimeout/,
);
const start = bundle.indexOf("    scheduleInitializeTimeout() {");
const end = bundle.indexOf("    clearInitializeTimeoutTimer() {", start);
assert.ok(
  start >= 0 && end > start,
  "locate the pinned Desktop timeout method",
);
const deadline = 30000;

function expireDeadline(transport, hostId, hostKind = "local") {
  let callback;
  const effects = { rejected: 0, reported: 0, states: [] };
  const method = vm.runInNewContext(
    `({${bundle.slice(start, end)}}).scheduleInitializeTimeout`,
    {
      to: { V5: "remote-control" },
      u2: "initialize",
      uH: "initialize timed out",
      uY: "timeout",
      setTimeout(fn, ms) {
        assert.equal(ms, deadline);
        callback = fn;
      },
    },
  );
  method.call({
    options: {
      transport: { kind: transport },
      hostId,
      hostConfig: { kind: hostKind },
      continueWaitingForStdioInitializeTimeout: hostId === "local",
      errorReporter: {
        reportNonFatal() {
          effects.reported++;
        },
      },
    },
    initializeStartedAtMs: 0,
    initialized: false,
    resolveInitialize() {},
    rejectInitialize() {
      effects.rejected++;
    },
    clearInitializeTimeoutTimer() {},
    logger: { warning() {} },
    getInitializeDurationMs: () => deadline,
    clientRequestQueue: new Map(),
    internalResponseHandlers: new Map(),
    getRetryDisplayState: () => "reconnecting",
    setConnectionState(state) {
      effects.states.push(state);
    },
  });
  assert.equal(typeof callback, "function");
  callback();
  return effects;
}

test("upstream local stdio initialization keeps waiting after its reporting deadline", () => {
  assert.deepEqual(expireDeadline("stdio", "local"), {
    rejected: 0,
    reported: 1,
    states: [],
  });
});

test("other transports and remote hosts retain upstream initialization failure behavior", () => {
  for (const [transport, host] of [
    ["websocket", "local"],
    ["stdio", "remote"],
  ]) {
    assert.deepEqual(expireDeadline(transport, host), {
      rejected: 1,
      reported: 0,
      states: ["reconnecting"],
    });
  }
  assert.deepEqual(expireDeadline("stdio", "local", "remote-control"), {
    rejected: 0,
    reported: 0,
    states: ["error"],
  });
});
