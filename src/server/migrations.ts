import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";

export async function readOptional(file: string) {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Publish complete files and persist the directory entry before discarding a
// previous format. A crash may leave an unused private temporary file.
export async function publish(file: string, data: string | Buffer) {
  const directory = path.dirname(file);
  const temporary = path.join(directory, ".pending-" + randomUUID());
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
    await syncDirectory(directory);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function exclusive<T>(directory: string, work: () => Promise<T>) {
  // The lock lives inside the writable volume. A heartbeat allows recovery
  // after a killed process while serializing other writers, including resets.
  const release = await lock(directory, {
    lockfilePath: path.join(directory, ".write-lock"),
    stale: 10000,
    retries: { retries: 60, minTimeout: 250, maxTimeout: 250 },
  });
  try {
    return await work();
  } finally {
    await release();
  }
}

// Each area owns its sequence. Retain unrelated entries on every update and
// commit only after the step has verified its durable result.
export async function migrate(
  directory: string,
  area: string,
  steps: Array<() => Promise<void>>,
) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await exclusive(directory, async () => {
    const file = path.join(directory, "migrations.json");
    const bytes = await readOptional(file);
    const versions = bytes ? JSON.parse(bytes.toString()) : {};
    if (
      !versions ||
      typeof versions !== "object" ||
      Array.isArray(versions) ||
      Object.entries(versions).some(
        ([name, v]) =>
          !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) ||
          !Number.isSafeInteger(v) ||
          Number(v) < 0,
      )
    )
      throw Error("Invalid migrations.json");
    let current: number = versions[area] ?? 0;
    if (current > steps.length)
      throw Error("Unsupported migration version for " + area);
    while (current < steps.length) {
      await steps[current]!();
      versions[area] = ++current;
      await publish(file, JSON.stringify(versions, null, 2) + "\n");
    }
  });
}
