import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { scryptSync } from "node:crypto";
import { openAuthStorage } from "../src/server/auth-storage.js";
import assert from "node:assert/strict";
import test from "node:test";

import { WebSocket } from "ws";
import serverModule from "../src/server/main.js";

const { startIpcBridgeServer } = serverModule;

async function startServer(t, basePath, onReady) {
  const app = await startIpcBridgeServer(
    { basePath, host: "127.0.0.1", port: 0 },
    { startMainApp: false },
  );
  if (onReady) onReady(app);
  else t.after(() => app.close());

  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("project picker hides only the active upload directory across workspace aliases", async (t) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "picker-"));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const workspace = path.join(parent, "workspace");
  const alias = path.join(parent, "alias");
  const upload = ".codex-web-internal";
  const root = path.join(workspace, upload);
  const project = path.join(workspace, "project");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(path.join(project, upload), { recursive: true });
  await fs.mkdir(path.join(workspace, ".other"));
  await fs.symlink(workspace, alias, "junction");

  async function list(directoryPath, directoriesOnly = true) {
    const { entries } = await serverModule.getWorkspaceDirectoryEntries(
      { directoryPath, directoriesOnly }, root,
    );
    return entries.map((entry) => entry.name);
  }
  assert.deepEqual(await list(workspace), ["project", ".other"]);
  assert.deepEqual(await list(alias), ["project", ".other"]);
  assert.deepEqual(await list(project), [upload]);
  assert.ok((await list(workspace, false)).includes(upload));
});

for (const scenario of ["shared", "unset", "missing", "relative", "all-in-one", "local"]) {
  test(`text uploads with ${scenario} storage`, async (t) => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "shared-uploads-"));
    const previous = { ...process.env };
    const warn = t.mock.method(console, "warn", () => {});
    t.after(async () => {
      for (const key of ["CODEX_WEB_UPLOAD_DIR", "CODEX_APP_SERVER_URL", "CODEX_ALL_IN_ONE", "CODEX_WEB_SHARED_UID", "TMPDIR"]) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await fs.rm(parent, { recursive: true, force: true });
    });
    const mount = path.join(parent, "mount");
    process.env.TMPDIR = parent;
    delete process.env.CODEX_WEB_UPLOAD_DIR;
    delete process.env.CODEX_APP_SERVER_URL;
    if (scenario !== "local") process.env.CODEX_APP_SERVER_URL = "unix:///run/codex/app-server.sock";
    process.env.CODEX_ALL_IN_ONE = scenario === "all-in-one" ? "1" : "0";
    process.env.CODEX_WEB_SHARED_UID = "0";
    if (scenario === "shared") await fs.mkdir(mount);
    if (scenario === "shared" || scenario === "missing") process.env.CODEX_WEB_UPLOAD_DIR = mount;
    if (scenario === "relative") process.env.CODEX_WEB_UPLOAD_DIR = "relative";

    let first;
    const origin = await startServer(t, "/", (app) => { first = app; });
    t.after(() => first?.close());
    const body = new FormData();
    body.append("files", new Blob(["CLI attachment probe"]), "probe.txt");
    const response = await fetch(origin + "/__backend/upload", {
      method: "POST",
      headers: { Origin: origin },
      body,
    });
    assert.equal(response.status, 200);
    const { files: [file] } = await response.json();
    assert.equal(file.path, file.fsPath);
    if (scenario !== "shared") assert.equal(path.dirname(path.dirname(file.fsPath)), parent);
    assert.equal(await fs.readFile(file.fsPath, "utf8"), "CLI attachment probe");
    if (scenario === "shared") {
      assert.equal(path.dirname(file.fsPath), path.join(mount, ".codex-web-internal", ".uploads"));
      await first.close();
      first = undefined;
      const restarted = await startServer(t, "/");
      const preview = await fetch(restarted + "/@fs" + file.fsPath);
      assert.equal(preview.status, 200);
      assert.equal(await preview.text(), "CLI attachment probe");
    }
    const warnings = warn.mock.calls.filter(({ arguments: [message] }) =>
      String(message).includes("CODEX_WEB_UPLOAD_DIR"));
    assert.equal(warnings.length, ["unset", "missing", "relative"].includes(scenario) ? 1 : 0);
    if (scenario === "missing") await assert.rejects(fs.stat(mount), { code: "ENOENT" });
  });
}

test("serves the complete application below a configured base path", async (t) => {
  const origin = await startServer(t, "/my/example/subdir/");
  const applicationUrl = `${origin}/my/example/subdir/`;

  const rootResponse = await fetch(`${origin}/`);
  assert.equal(rootResponse.status, 404);

  const redirectResponse = await fetch(
    `${origin}/my/example/subdir?source=test`,
    { redirect: "manual" },
  );
  assert.equal(redirectResponse.status, 302);
  assert.equal(
    redirectResponse.headers.get("location"),
    "/my/example/subdir/?source=test",
  );

  const indexResponse = await fetch(applicationUrl);
  assert.equal(indexResponse.status, 200);
  const indexHtml = await indexResponse.text();
  assert.match(indexHtml, /<base href="\/my\/example\/subdir\/" \/>/);
  assert.match(
    indexHtml,
    /<link rel="manifest" href="\/my\/example\/subdir\/manifest\.json" crossorigin="use-credentials" \/>/,
  );

  // A root-relative entry script or modulepreload silently breaks nested
  // deployments even when the wrapper and its own preload return HTTP 200.
  assert.doesNotMatch(indexHtml, /(?:src|content)="\/assets\//);
  assert.match(indexHtml, /content="\.\/assets\/async\/[^"]+\.js"/);
  assert.equal((await fetch(`${applicationUrl}assets/preload.js`)).status, 200);
  assert.equal((await fetch(`${applicationUrl}thread/example`)).status, 200);
  assert.equal(
    (await fetch(`${applicationUrl}__backend/upload`, { method: "POST" }))
      .status,
    400,
  );
  assert.equal(
    (await fetch(`${origin}/__backend/upload`, { method: "POST" })).status,
    404,
  );

  const manifest = await (await fetch(`${applicationUrl}manifest.json`)).json();
  assert.equal(manifest.start_url, ".");
  assert.equal(manifest.scope, ".");
  assert.equal(manifest.share_target.action, "share/receive");
  assert.equal(manifest.icons[0].src, "assets/pwa-icon-512.png");

  await new Promise((resolve, reject) => {
    const socket = new WebSocket(
      applicationUrl.replace(/^http/u, "ws") + "__backend/ipc",
    );
    socket.addEventListener("open", () => {
      socket.close();
      resolve();
    });
    socket.addEventListener("error", reject);
  });
});

test("styles and lazy imports stay inside the deployed asset directory", async (t) => {
  const origin = await startServer(t, "/ci/nested/");
  const base = new URL("/ci/nested/assets/", origin);
  const dir = path.resolve("scratch/asar/webview/assets");
  const targets = new Set();

  // Resolve actual bundle references as the browser does. An incorrect
  // relative path can still return 200 from the HTML navigation fallback.
  for (const name of await fs.readdir(dir, { recursive: true })) {
    const css = name.endsWith(".css");
    if (!css && !name.endsWith(".js")) continue;
    const source = readFileSync(path.join(dir, name), "utf8");
    const refs = css
      ? /url\(\s*["']?([^"')\s]+\.(?:woff2?|svg|png|webp))["']?\s*\)/g
      : /import\(\s*["']([^"']*dotnet\.js)["']/g;
    const owner = new URL(name.split(path.sep).join("/"), base);
    for (const [, ref] of source.matchAll(refs)) {
      if (/^(?:https?:|data:)/.test(ref)) continue;
      const target = new URL(ref, owner);
      assert.ok(target.href.startsWith(base.href), name + " references " + ref);
      targets.add(target.href);
    }
  }

  for (const asset of ["OpenAISans-Regular.", "KaTeX_Main-Regular.", "dotnet.js"]) {
    assert.ok([...targets].some((url) => url.startsWith(base.href + asset)), asset);
  }
  for (const url of targets) {
    const response = await fetch(url, { method: "HEAD" });
    assert.equal(response.status, 200, url);
    assert.doesNotMatch(response.headers.get("content-type"), /text\/html/, url);
  }
});

test("keeps serving the application at the root by default", async (t) => {
  const origin = await startServer(t, "/");
  const response = await fetch(`${origin}/`);

  assert.equal(response.status, 200);
  assert.match(await response.text(), /<base href="\/" \/>/);
});

test(
  "logout revokes IPC and attachment access for just the signed-out session",
  { timeout: 10000 },
  async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "web-ipc-"));
    const previous = { ...process.env };
    process.env.CODEX_WEB_AUTH_ENABLED = "1";
    process.env.CODEX_WEB_AUTH_DIR = path.join(directory, "auth");
    process.env.CODEX_WEB_MIGRATIONS_DIR = path.join(directory, "metadata");
    t.after(async () => {
      for (const name of [
        "CODEX_WEB_AUTH_ENABLED",
        "CODEX_WEB_AUTH_DIR",
        "CODEX_WEB_MIGRATIONS_DIR",
      ]) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
      await fs.rm(directory, { recursive: true, force: true });
    });
    const password = "fixture-password";
    const salt = Buffer.alloc(16);
    const storage = await openAuthStorage();
    await storage.update(async () => ({
      username: "test",
      salt: salt.toString("hex"),
      hash: scryptSync(password, salt, 64).toString("hex"),
    }));
    const origin = await startServer(t, "/ipc/");
    async function login() {
      const response = await fetch(origin + "/ipc/__auth/login", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ username: "test", password }),
      });
      assert.equal(response.status, 200);
      return response.headers.get("set-cookie").split(";")[0];
    }
    const first = await login();
    const other = await login();
    // A cached preview URL must still require an active session. Use the
    // real multipart route so the file and its URL are both known to exist.
    const upload = (cookie) => {
      const body = new FormData();
      body.append("files", new Blob(["draft"]), "draft.txt");
      return fetch(origin + "/ipc/__backend/upload", {
        method: "POST",
        headers: { Origin: origin, Cookie: cookie },
        body,
      });
    };
    const uploaded = await upload(first);
    assert.equal(uploaded.status, 200);
    const {
      files: [file],
    } = await uploaded.json();
    t.after(() => fs.unlink(file.fsPath));
    const preview = (cookie) =>
      fetch(origin + "/ipc/@fs" + file.fsPath, {
        headers: { Cookie: cookie },
      });
    assert.equal(await (await preview(first)).text(), "draft");

    const tabs = [first, first, other].map(
      (cookie) =>
        new WebSocket(origin.replace(/^http/, "ws") + "/ipc/__backend/ipc", {
          origin,
          headers: { Cookie: cookie },
        }),
    );
    t.after(() => tabs.forEach((tab) => tab.terminate()));
    await Promise.all(tabs.map((tab) => once(tab, "open")));
    const closed = Promise.all(
      tabs.slice(0, 2).map((tab) => once(tab, "close")),
    );
    const response = await fetch(origin + "/ipc/__auth/logout", {
      method: "POST",
      headers: { Origin: origin, Cookie: first },
    });
    assert.equal(response.status, 200);
    await closed;
    assert.equal(tabs[2].readyState, WebSocket.OPEN);
    tabs[2].terminate();
    assert.equal((await preview(first)).status, 401);
    assert.equal((await upload(first)).status, 401);
    assert.equal(await (await preview(other)).text(), "draft");
  },
);
