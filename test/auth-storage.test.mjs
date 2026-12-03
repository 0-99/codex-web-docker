import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import { installFilePreviews } from "../src/server/file-preview.js";
import { openAuthStorage } from "../src/server/auth-storage.js";
import { migrate } from "../src/server/migrations.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "web-storage-"));
  const auth = path.join(root, "auth");
  const metadata = path.join(root, "codex-web");
  const env = [
    "CODEX_WEB_AUTH_DIR",
    "CODEX_WEB_AUTH_KEY_FILE",
    "CODEX_WEB_MIGRATIONS_DIR",
  ];
  const previous = env.map((k) => process.env[k]);
  process.env.CODEX_WEB_AUTH_DIR = auth;
  process.env.CODEX_WEB_MIGRATIONS_DIR = metadata;
  delete process.env.CODEX_WEB_AUTH_KEY_FILE;
  await fs.mkdir(auth);
  t.after(async () => {
    env.forEach((k, i) => {
      if (previous[i] === undefined) delete process.env[k];
      else process.env[k] = previous[i];
    });
    await fs.rm(root, { force: true, recursive: true });
  });
  return {
    root,
    auth,
    metadata,
    legacy: path.join(auth, "credentials.json"),
    ledger: path.join(metadata, "migrations.json"),
  };
}
const account = {
  username: "test-login",
  salt: "ab".repeat(16),
  hash: "cd".repeat(64),
};
test("resume interrupted cleanup and preserve other migration areas", async (t) => {
  const { auth, metadata, legacy, ledger } = await fixture(t);
  await migrate(metadata, "workspace-access", [async () => {}]);
  await fs.writeFile(legacy, JSON.stringify(account));
  const store = await openAuthStorage();
  assert.deepEqual(await store.read(), account);
  assert.deepEqual(JSON.parse(await fs.readFile(ledger)), {
    "workspace-access": 1,
    "web-auth": 1,
  });
  await assert.rejects(fs.stat(legacy), { code: "ENOENT" });
  const encrypted = path.join(auth, "credentials.enc");
  assert.ok(!(await fs.readFile(encrypted)).includes(account.username));
  // Recreate the interruption points on either side of legacy cleanup.
  await fs.writeFile(ledger, '{"workspace-access":1}');
  await fs.writeFile(
    legacy,
    JSON.stringify({ ...account, username: "conflict" }),
  );
  await assert.rejects(openAuthStorage(), /Conflicting/);
  assert.ok(await fs.stat(legacy));
  await fs.writeFile(legacy, JSON.stringify(account));
  await openAuthStorage();
  await fs.writeFile(ledger, '{"workspace-access":1}');
  assert.deepEqual(await (await openAuthStorage()).read(), account);
  await fs.rm(encrypted);
  await assert.rejects(openAuthStorage(), { code: "ENOENT" });
});
test("missing or changed keys and damaged credentials cannot reopen setup", async (t) => {
  const { root, auth } = await fixture(t);
  const external = path.join(root, "mounted-key");
  process.env.CODEX_WEB_AUTH_KEY_FILE = external;
  await assert.rejects(openAuthStorage(), /Missing.*key/);
  const key = randomBytes(32);
  await fs.writeFile(external, key);
  const store = await openAuthStorage();
  await store.update(async () => account);
  await fs.writeFile(external, randomBytes(32));
  await assert.rejects(openAuthStorage(), /authenticate/);
  await fs.writeFile(external, key);
  const file = path.join(auth, "credentials.enc");
  const bytes = await fs.readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await fs.writeFile(file, bytes);
  await assert.rejects(openAuthStorage(), /authenticate/);
  delete process.env.CODEX_WEB_AUTH_KEY_FILE;
  await assert.rejects(openAuthStorage(), /Missing.*key/);
});
test("previews exclude private storage and mounted keys while preserving ordinary media ranges", async (t) => {
  const { root, auth } = await fixture(t);
  const key = path.join(root, "external-key");
  process.env.CODEX_WEB_AUTH_KEY_FILE = key;
  await fs.writeFile(key, randomBytes(32));
  await openAuthStorage();
  const app = Fastify();
  installFilePreviews(app, "/files/");
  t.after(() => app.close());
  const alias = path.join(root, "alias");
  await fs.symlink(path.join(auth, "credentials.enc"), alias);
  const hard = path.join(root, "mounted-alias");
  await fs.link(key, hard);
  for (const file of [alias, key, hard, path.join(auth, "credentials.enc")])
    assert.equal((await app.inject("/files" + file)).statusCode, 404);
  const text = path.join(root, "example.txt");
  await fs.writeFile(text, "preview");
  assert.equal((await app.inject("/files" + text)).body, "preview");
  assert.equal(
    (
      await app.inject({
        url: "/files" + text,
        headers: { Range: "bytes=0-2" },
      })
    ).body,
    "pre",
  );
});
