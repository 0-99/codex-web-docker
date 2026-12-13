import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { verifyLegacyWorkspaceRoute } from "../../src/server/workspace-routing.js";

const root = "../../scratch/asar/.vite/build/";
function desktopFile(name) {
  return readFileSync(new URL(root + name, import.meta.url), "utf8");
}
const bundle = desktopFile("app-server-host.js");
const bootstrap = desktopFile("early-bootstrap-868-c80a8c56aa1c07c1.js");
const main = desktopFile("early-bootstrap-916-acea3364d7c16253.js");
function between(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `locate pinned Desktop ${start}`);
  return source.slice(from, to);
}

// Load the pinned host's actual schema and version modules without starting
// the utility process. The entrypoint marker deliberately fails on a repack.
const entry = "var o = s((s.s = 69397));";
assert.ok(bundle.includes(entry));
const host = { exports: {} };
vm.runInNewContext(bundle.replace(entry, "var o = s;"), {
  module: host,
  require: createRequire(import.meta.url),
  Buffer,
  URL,
  process,
  TextEncoder,
  TextDecoder,
  AbortController,
  DOMException,
  setTimeout,
  clearTimeout,
});
const schemas = host.exports(10931);
const versions = host.exports(38600);
function desktopContext(env) {
  return vm.createContext({
    process: { env },
    e1: schemas,
    ui: versions,
    Buffer,
    URL,
    AbortController,
    DOMException,
    td: { u: () => Promise.withResolvers() },
    tf: { y: (error) => error?.name === "AbortError" },
    tc: {
      _: async (promise, signal) => {
        const value = await promise;
        signal.throwIfAborted();
        return value;
      },
    },
  });
}
const routingSource = between(
  bundle,
  "let ua = e1.Ikc({ exp:",
  "function uy(e) {",
);
export const optInEnv = { CODEX_WEB_ALLOW_VERIFIED_LEGACY_ROUTING: "1" };
export const routeUrl = vm.runInNewContext(
  "(" +
    between(
      bootstrap,
      "function c(e, t, r) {\n        for (let e of (r.signal",
      "function d(e, t)",
    ) +
    ")",
  { URL },
);
const initialize = between(
  bundle,
  "((n = this.options),\n                  (i = (0, ta.Pp)",
  ",\n                ));",
);
export function initializeRequest(options) {
  return vm.runInNewContext(initialize, {
    options,
    ta: { Pp: () => undefined },
    u2: "__codex_initialize__",
    uX: { JX: "ci", ES: () => ({}) },
    u1: { ts: "form" },
    u0: { gC: [] },
  });
}
export function token(account = "ci-account", user = "ci-user", extra = {}) {
  const payload = {
    exp: Math.floor(Date.now() / 1000) + 86400,
    "https://api.openai.com/auth": {
      chatgpt_account_id: account,
      user_id: user,
      chatgpt_user_id: user,
      chatgpt_plan_type: "plus",
      ...extra,
    },
    email: "ci@example.invalid",
  };
  return (
    "ci." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".ci"
  );
}
export const account = () => ({
  account: { type: "chatgpt", email: "ci@example.invalid", planType: "plus" },
  requiresOpenaiAuth: true,
});
export const requirements = () => ({ requirements: null });
export const accounts = () => ({
  accounts: [
    {
      id: "ci-account",
      workspace_backend_origin: "NO_CONSTRAINT",
      account_routing_override: "NO_CONSTRAINT",
    },
  ],
});
export const accountUrl =
  "https://bootstrap.example.invalid/backend-api/wham/accounts/check";

export function fixture(overrides = {}, env = optInEnv) {
  const state = {
    account: account(),
    requirements: requirements(),
    token: token(),
    ...overrides,
  };
  const requests = [];
  const client = {
    appServerVersion: "0.155.1",
    options: {},
    getAuthToken: async () => state.token,
    sendAppServerExtensionRequest: async (method) =>
      method === "account/read" ? state.account : state.requirements,
  };
  client.options.verifyLegacyWorkspaceRouting = async ({ token, signal }) =>
    verifyLegacyWorkspaceRoute({
      token,
      signal,
      accountUrl,
      headers: {
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-ID": "ci-account",
      },
      fetch: async (url, init) => {
        requests.push({ url, init });
        return Response.json(accounts());
      },
      readState: async () => state,
    });
  return { state, client, requests, routing: routingClient(client, env) };
}
export function routingClient(client, env = {}) {
  const local = desktopContext(env);
  const Routing = vm.runInContext(routingSource + "\n u_", local);
  return new Routing(client, () => {});
}

// Exercise both sides of the Desktop-to-utility RPC boundary, including the
// actual header builder. Only the transport and external services are fixtures.
export function wireVerifier(
  client,
  fetch,
  host = "local",
  transport = "stdio",
) {
  const context = desktopContext({});
  const claims = vm.runInContext(routingSource + "\n uc", context);
  const hp = vm.runInNewContext(
    between(
      bootstrap,
      "function u(e, t) {\n        let r;\n        return (0, i.Xzz)",
      "      r.d(\n",
    ) + "\n({ YK: u, hJ: p })",
    {
      process: { env: {} },
      URL,
      i: { Xzz: (base, path) => base + path },
      a: { MR: claims },
      s: { J: () => "codex-web-routing-test" },
      o: { y: () => "test" },
    },
  );
  const source = between(
    main,
    "verifyLegacyWorkspaceRouting: async (token)",
    "continueWaitingForStdioInitializeTimeout:",
  );
  const verify = vm.runInNewContext(
    "({" + source + "}).verifyLegacyWorkspaceRouting",
    {
      e: host,
      t: { id: host },
      a: { launch: { kind: transport } },
      hp,
      o: {
        desktopOriginator: "codex_desktop",
        prodApiBaseUrl: new URL("/backend-api", accountUrl).href,
      },
      u: {
        ...client,
        getBackendAuthSignal: () => new AbortController().signal,
      },
      options: { applicationNetwork: { fetch } },
      __codexWebVerifyLegacyWorkspaceRoute: verifyLegacyWorkspaceRoute,
    },
  );
  const bridge = between(
    bundle,
    "verifyLegacyWorkspaceRouting: ({ token })",
    "readLegacyWslCwds: n.",
  );
  return vm.runInNewContext("({" + bridge + "}).verifyLegacyWorkspaceRouting", {
    i: { verifyLegacyWorkspaceRouting: verify },
  });
}
