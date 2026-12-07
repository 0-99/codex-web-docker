import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import dependencyPins from "../../dependency-pins.json" with { type: "json" };

// Only public, pinned packages are downloaded here. Test data is created later,
// inside a network namespace with loopback as its only interface.
// The native binary and companion container deliberately test the same stable
// release. Historical Desktop pins are not supported compatibility targets.
const { version, npm } = dependencyPins.packages["codex-cli"];
const archiveName = npm.package.split("/").at(-1);
const directory = path.resolve("scratch/integration-cli", version);
await fs.mkdir(directory, { recursive: true });
const response = await fetch(
  `https://registry.npmjs.org/${npm.package}/-/${archiveName}-${version}-linux-x64.tgz`,
);
assert.ok(response.ok, `CLI download: HTTP ${response.status}`);
const bytes = Buffer.from(await response.arrayBuffer());
assert.equal(
  `sha256-${createHash("sha256").update(bytes).digest("base64")}`,
  npm.checksums["linux-x64"],
  "CLI package checksum",
);
const archive = path.join(directory, "cli.tgz");
await fs.writeFile(archive, bytes);
execFileSync("tar", ["-xzf", archive, "-C", directory]);
const binary = path.join(
  directory,
  "package/vendor/x86_64-unknown-linux-musl/bin/codex",
);
await fs.access(binary);
const reportedVersion = execFileSync(binary, ["--version"], {
  encoding: "utf8",
}).trim();
assert.equal(reportedVersion, `codex-cli ${version}`);
console.log(reportedVersion);
if (process.env.GITHUB_ENV)
  await fs.appendFile(
    process.env.GITHUB_ENV,
    `CODEX_TEST_CLI_PATH=${binary}\n`,
  );
else console.log(`CODEX_TEST_CLI_PATH=${binary}`);
