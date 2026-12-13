import fs from "node:fs/promises";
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

async function startServer(t, basePath) {
  const app = await startIpcBridgeServer(
    { basePath, host: "127.0.0.1", port: 0 },
    { startMainApp: false },
  );
  t.after(() => app.close());

  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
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

test("keeps serving the application at the root by default", async (t) => {
  const origin = await startServer(t, "/");
  const response = await fetch(`${origin}/`);

  assert.equal(response.status, 200);
  assert.match(await response.text(), /<base href="\/" \/>/);
});

test(
  "logout closes every IPC tab of this session and preserves a separate login",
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
  },
);
