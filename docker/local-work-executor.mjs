#!/usr/bin/env node
import { WebSocket } from "ws";
import { appServerConnection } from "./app-server-connection.mjs";
import { integerSetting } from "./retry-policy.mjs";

function fail(message) {
  console.error("local-work-executor:", message);
  process.exit(64);
}

// process/spawn starts outside the Codex sandbox. Accept only the pinned
// Linux Desktop invocation, never an arbitrary command, registry or config.
// Unknown sandbox overrides must fail closed rather than silently disappear.
if (process.env.CODEX_WEB_LOCAL_WORK === "0") fail("Local Work is disabled");
const args = process.argv.slice(2);
const gates = args[0] === "-c" && args[1] === "features.statsig_gates=true";
const [
  config,
  login,
  mode,
  countFlag,
  count,
  remoteFlag,
  remote,
  idFlag,
  id,
  ...extra
] = args.slice(gates ? 2 : 0);
if (
  config !== "-c" ||
  login !== 'forced_login_method="chatgpt"' ||
  mode !== "exec-server" ||
  countFlag !== "--concurrent-requests" ||
  !/^[1-9][0-9]*$/.test(count) ||
  !Number.isSafeInteger(Number(count)) ||
  remoteFlag !== "--remote" ||
  remote !== "https://codex-cloud-environments.chatgpt.com/api" ||
  idFlag !== "--environment-id" ||
  !id ||
  !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(id) ||
  extra.length
)
  fail("unsupported Local Work invocation");

const connection = appServerConnection(fail);
const handshakeTimeout = integerSetting(
  process.env,
  "HANDSHAKE_TIMEOUT_MS",
  10000,
  1,
);
const socket = new WebSocket(connection.url, {
  ...connection.options,
  handshakeTimeout,
  perMessageDeflate: false,
});

// A handle belongs to one connection. Desktop owns retries; replaying spawn
// after a transport failure could register the same environment twice.
const processHandle = "local-work";
let phase = "initialize";
let timer = setTimeout(
  () => finish(1, "executor startup timed out"),
  handshakeTimeout,
);
function send(method, params, id) {
  socket.send(JSON.stringify({ method, params, id }));
}
function finish(code, diagnostic) {
  if (phase === "done") return;
  phase = "done";
  clearTimeout(timer);
  if (diagnostic) console.error("local-work-executor:", diagnostic);
  process.exitCode = code;
  process.stdin.destroy();
  // App-server also kills connection-owned processes on unexpected disconnect.
  socket.terminate();
}

function stop() {
  if (phase === "done" || phase === "stopping") return;
  if (phase !== "running" || socket.readyState !== WebSocket.OPEN)
    return finish(0);
  phase = "stopping";
  send("process/kill", { processHandle }, 3);
  timer = setTimeout(() => finish(1, "executor shutdown timed out"), 5000);
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
// Desktop keeps stdin open for the child's lifetime. This invocation uses
// the CLI's own login; stdin is not a channel for Web credentials.
process.stdin.once("end", stop);
process.stdin.resume();

socket.on("error", () => finish(1, "app-server connection failed"));
socket.on("close", () => finish(1, "app-server disconnected"));
socket.on("open", () => {
  send(
    "initialize",
    {
      clientInfo: { name: "codex_web_local_work", version: "1" },
      capabilities: { experimentalApi: true },
    },
    1,
  );
});
socket.on("message", (raw) => {
  if (phase === "done") return;
  let message;
  try {
    message = JSON.parse(raw.toString());
  } catch {
    return finish(1, "invalid app-server response");
  }
  if (!message || typeof message !== "object")
    return finish(1, "invalid app-server response");
  const { id, method, params, result, error } = message;
  if (error) return finish(1, "app-server rejected executor request");
  if (phase === "initialize" && id === 1 && result) {
    phase = "spawn";
    send("initialized", {});
    send(
      "process/spawn",
      {
        processHandle,
        command: ["/usr/local/bin/codex", ...args],
        cwd: "/workspace",
        streamStdin: true,
        streamStdoutStderr: true,
        timeoutMs: null,
        outputBytesCap: null,
        // Inherit the CLI container's account, paths and sandbox settings.
        // Web-only sockets and secrets are not valid in the CLI container.
        env: {
          CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE: "true",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_work_desktop",
          LOG_FORMAT: "json",
          RUST_LOG: "info,codex_exec_server::remote=info",
        },
      },
      2,
    );
  } else if (phase === "spawn" && id === 2 && result) {
    clearTimeout(timer);
    phase = "running";
  } else if (params?.processHandle === processHandle) {
    if (method === "process/outputDelta") {
      const stream =
        params.stream === "stderr" ? process.stderr : process.stdout;
      if (typeof params.deltaBase64 !== "string")
        return finish(1, "invalid executor output");
      if (!stream.write(Buffer.from(params.deltaBase64, "base64"))) {
        socket.pause();
        stream.once("drain", () => socket.resume());
      }
    } else if (method === "process/exited") {
      const code = params.exitCode;
      finish(Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1);
    }
  }
});
