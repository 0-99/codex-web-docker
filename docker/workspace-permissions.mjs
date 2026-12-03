import fs from "node:fs/promises";
import path from "node:path";
import { migrate, readOptional } from "../src/server/migrations.js";
const metadata = process.env.CODEX_WEB_MIGRATIONS_DIR;
const area = "workspace-access";
async function share(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() && !stat.isDirectory()) continue;
    // Mirror the CLI owner's access to the shared group only inside the project
    // tree. Preserve foreign owners and skip hard links and symlinks.
    if (
      stat.uid === 1000 &&
      stat.gid === 1000 &&
      (stat.isDirectory() || stat.nlink === 1)
    ) {
      const mode =
        (stat.mode & 0o7777) |
        ((stat.mode & 0o700) >> 3) |
        (stat.isDirectory() ? 0o2000 : 0);
      if ((stat.mode & 0o7777) !== mode) await fs.chmod(file, mode);
    }
    if (stat.isDirectory()) await share(file);
  }
}
// The CLI owns the projects. Only the Web user may commit the ledger entry.
switch (process.argv[2]) {
  case "version": {
    const bytes = await readOptional(path.join(metadata, "migrations.json"));
    const version = bytes ? (JSON.parse(bytes)[area] ?? 0) : 0;
    if (version !== 0 && version !== 1)
      throw Error("Unsupported workspace migration");
    console.log(version);
    break;
  }
  case "share":
    await share("/data/workspace");
    break;
  case "complete":
    await migrate(metadata, area, [async () => {}]);
    break;
  default:
    throw Error("Unknown workspace operation");
}
