// Only this initializer changes ownership. Existing volumes hide the ownership
// baked into the image. Protect the parent too, so the CLI cannot rename auth/.
import fs from "node:fs";
import path from "node:path";
const uid = process.env.CODEX_WEB_SHARED_UID === "1" ? 1000 : 1001;
function directory(name, owner, mode) {
  if (!fs.existsSync(name)) fs.mkdirSync(name, { mode: 0o700 });
  if (!fs.lstatSync(name).isDirectory())
    throw Error("Expected directory: " + name);
  fs.chownSync(name, owner, owner === 0 ? 0 : 1000);
  fs.chmodSync(name, mode);
}
function transfer(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const stat = fs.lstatSync(file);
    // Never follow user-controlled links while running as root.
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) transfer(file);
    if (stat.uid === uid) continue;
    if (stat.isFile() && stat.nlink !== 1)
      throw Error("Ambiguous hard link in private data: " + file);
    fs.lchownSync(file, uid, 1000);
  }
}
directory("/data", 0, 0o755);
directory("/data/cli", 1000, 0o700);
directory("/data/workspace", 1000, 0o2770);
for (const name of ["web", "auth", "codex-web"]) {
  const dir = "/data/" + name;
  directory(dir, uid, 0o700);
  transfer(dir);
}
directory("/run/codex-web", 1000, 0o750);
