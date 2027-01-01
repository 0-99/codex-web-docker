import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { installUploadRetention } from "../src/server/upload-retention.js";

const day = 86400000;

async function fixture(t, value) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "web-retention-"));
  const root = path.join(parent, ".codex-web-internal", ".uploads");
  await fs.mkdir(root, { recursive: true });
  const previous = process.env.CODEX_WEB_UPLOAD_RETENTION_DAYS;
  if (value === undefined) delete process.env.CODEX_WEB_UPLOAD_RETENTION_DAYS;
  else process.env.CODEX_WEB_UPLOAD_RETENTION_DAYS = value;
  const app = Fastify();
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_WEB_UPLOAD_RETENTION_DAYS;
    else process.env.CODEX_WEB_UPLOAD_RETENTION_DAYS = previous;
    await app.close();
    await fs.rm(parent, { recursive: true, force: true });
  });
  async function old(name = randomUUID(), dir = root) {
    const file = path.join(dir, name);
    await fs.writeFile(file, "attachment");
    const time = new Date(Date.now() - 40 * day);
    await fs.utimes(file, time, time);
    return file;
  }
  return { app, root, parent, old };
}

test("unlimited retention is the default and invalid settings never delete files", async (t) => {
  for (const value of [undefined, "", "0", "-1", "1.5", "30d", "1e2"]) {
    await t.test(String(value), async (t) => {
      const { app, root, old } = await fixture(t, value);
      const file = await old();
      const warnings = t.mock.method(console, "warn", () => {});
      await installUploadRetention(app, root);
      await fs.access(file);
      assert.equal(warnings.mock.callCount(), value && value !== "0" ? 1 : 0);
    });
  }
});

test("startup expires only old generated files in the active directory", async (t) => {
  const { app, root, parent, old } = await fixture(t, "30");
  const expired = [await old(), await old(randomUUID() + ".png")];
  const sibling = path.join(parent, ".codex-web-internal", ".other");
  await fs.mkdir(sibling);
  const outside = await old(randomUUID(), sibling);
  const link = path.join(root, randomUUID());
  await fs.symlink(outside, link);
  const nested = path.join(root, randomUUID());
  await fs.mkdir(nested);
  const recent = path.join(root, randomUUID());
  await fs.writeFile(recent, "new");
  const keep = [recent, outside, await old(".gitignore"), await old("manual.txt"),
    await old(randomUUID() + ".zip"), await old(randomUUID(), nested)];
  await installUploadRetention(app, root);
  for (const file of expired) await assert.rejects(fs.stat(file), { code: "ENOENT" });
  for (const file of keep) await fs.access(file);
  assert.equal(await fs.readlink(link), outside);
});

test("daily cleanup stops when Web closes", async (t) => {
  const { app, root, old } = await fixture(t, "30");
  t.mock.timers.enable({ apis: ["setInterval"] });
  await installUploadRetention(app, root);
  const file = await old();
  t.mock.timers.tick(day);
  await app.close();
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});
