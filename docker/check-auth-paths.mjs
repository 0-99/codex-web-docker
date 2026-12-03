// Test effective access under the CLI identity, including bind mount permissions.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { authPaths } from "../src/server/auth-storage.js";
async function accessible(file, mode) {
  try {
    await fs.access(file, mode);
    return true;
  } catch (error) {
    if (["EACCES", "ENOENT", "EPERM", "EROFS"].includes(error.code))
      return false;
    throw error;
  }
}
const { directory, metadata, external } = authPaths();
for (const target of [directory, metadata, ...(external ? [external] : [])]) {
  if (await accessible(target, constants.R_OK))
    throw Error("CLI can read private Web storage: " + target);
  let ancestor = path.resolve(target);
  while (true) {
    if (await accessible(ancestor, constants.W_OK))
      throw Error("CLI can replace private Web storage under " + ancestor);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
}
