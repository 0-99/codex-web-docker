import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";

const day = 24 * 60 * 60 * 1000;
// The multipart handler uses randomUUID() and only retains raster suffixes.
// Never recurse or remove arbitrary workspace files, links or .gitignore.
const uploadName = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:\.(?:png|jpe?g|gif|webp))?$/;

async function removeExpired(root: string, cutoff: number) {
  // A workspace user can replace the directory between daily passes.
  // On Linux pin it for the entire sweep so a rename cannot redirect deletes.
  const handle = process.platform === "linux"
    ? await fs.open(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    : undefined;
  try {
    if (!handle && !(await fs.lstat(root)).isDirectory()) return;
    const directory = handle ? `/proc/self/fd/${handle.fd}` : root;
    for await (const entry of await fs.opendir(directory)) {
      if (!entry.isFile() || !uploadName.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      try {
        const stat = await fs.lstat(file);
        if (stat.isFile() && stat.mtimeMs <= cutoff) await fs.unlink(file);
      } catch (error) {
        // Another instance may have already expired the same upload.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") console.warn("[uploads] Cannot expire attachment", code);
      }
    }
  } finally {
    await handle?.close();
  }
}

export async function installUploadRetention(app: FastifyInstance, root: string) {
  const value = process.env.CODEX_WEB_UPLOAD_RETENTION_DAYS?.trim();
  if (!value || value === "0") return;
  const age = Number(value) * day;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(age)) {
    console.warn("[uploads] Invalid CODEX_WEB_UPLOAD_RETENTION_DAYS. Automatic deletion disabled.");
    return;
  }

  // Never overlap sweeps on slow volumes or keep a closed server alive.
  let running: Promise<void> | undefined;
  function sweep() {
    running ??= removeExpired(root, Date.now() - age)
      .catch((error) => console.warn("[uploads] Cleanup failed", error.code))
      .finally(() => { running = undefined; });
    return running;
  }
  await sweep();
  const timer = setInterval(sweep, day).unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await running;
  });
}
