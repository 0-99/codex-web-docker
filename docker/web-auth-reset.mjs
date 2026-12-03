#!/usr/bin/env node
import { openAuthStorage } from "../src/server/auth-storage.js";
import { execFileSync } from "node:child_process";
if (process.argv[2] !== "reset") {
  console.error("Usage: node docker/web-auth-reset.mjs reset");
  process.exit(2);
}
// Keep the encrypted reset record readable by the Web process after docker exec.
if (process.getuid?.() === 0 && process.env.CODEX_ALL_IN_ONE === "1") {
  const uid = process.env.CODEX_WEB_SHARED_UID === "1" ? "1000" : "1001";
  execFileSync(
    "su-exec",
    [uid + ":1000", process.execPath, ...process.argv.slice(1)],
    { stdio: "inherit" },
  );
} else {
  const store = await openAuthStorage();
  await store.update(async () => null);
  console.log(
    "Web login reset. Restart the container and use the new setup code from its logs.",
  );
}
