import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  "scratch/asar/.vite/build/early-bootstrap-868-c80a8c56aa1c07c1.js",
  "utf8",
);
// Extract the inner invocation so retries cannot obscure the first exit status.
const start = source.lastIndexOf(
  "async function (e, t) {",
  source.indexOf("...a0, ...t.env"),
);
const end = source.indexOf(")(t, r),", start);
assert.ok(start >= 0 && end > start, "locate the pinned Desktop GitHub helper");
const runGitHub = vm.runInNewContext(`(${source.slice(start, end)})`, {
  a0: {},
  E: { rsL: () => false, SSJ: () => null, SDF: async (child) => child },
  ik: { fj: (args) => args.join(" ") },
  tG: { I: (environment) => environment },
  process,
});

function client(spawn) {
  return {
    appServerClient: { id: "local", hostConfig: { kind: "local" }, spawn },
  };
}

test("pinned Desktop classifies missing gh and keeps failing versions unsuccessful", async () => {
  const missing = await runGitHub(
    ["--version"],
    client(async () => ({
      stdout: "",
      stderr: "gh: command not found (unavailable in the Codex Web runtime)",
      code: 127,
      signal: null,
    })),
  );
  assert.equal(missing.success, false);
  assert.equal(missing.isExecutableMissing, true);
  const failed = await runGitHub(
    ["--version"],
    client(async () => ({
      stdout: "",
      stderr: "version probe failed",
      code: 3,
      signal: null,
    })),
  );
  assert.equal(failed.success, false);
  assert.equal(failed.isExecutableMissing, false);
  const spawnFailure = await runGitHub(
    ["--version"],
    client(async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }),
  );
  assert.equal(spawnFailure.success, false);
  assert.equal(spawnFailure.isExecutableMissing, true);
});
