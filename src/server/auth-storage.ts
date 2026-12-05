import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  exclusive,
  migrate,
  publish,
  readOptional,
  syncDirectory,
} from "./migrations";

export type Credentials = {
  username: string;
  salt: string;
  hash: string;
  workFactor?: 5;
  totp?: { secret: string; lastStep: number; recovery: string[] };
};
export function authPaths() {
  const directory = path.resolve(
    process.env.CODEX_WEB_AUTH_DIR || "/data/auth",
  );
  const metadata = path.resolve(
    process.env.CODEX_WEB_MIGRATIONS_DIR ||
      path.join(
        process.env.CODEX_WEB_USER_DATA_DIR || path.dirname(directory),
        "codex-web",
      ),
  );
  const external = process.env.CODEX_WEB_AUTH_KEY_FILE;
  return {
    directory,
    metadata,
    external,
    keyFile: path.resolve(external || path.join(directory, "keys/auth.key")),
  };
}
function validate(value: Credentials) {
  const factor = value?.totp;
  if (
    !value ||
    typeof value.username !== "string" ||
    !value.username ||
    !/^([0-9a-f]{32})$/.test(value.salt) ||
    !/^[0-9a-f]{128}$/.test(value.hash) ||
    (value.workFactor !== undefined && value.workFactor !== 5) ||
    (factor !== undefined &&
      (!factor ||
        !/^[A-Z2-7]{32}$/.test(factor.secret) ||
        !Number.isSafeInteger(factor.lastStep) ||
        !Array.isArray(factor.recovery) ||
        !factor.recovery.every(
          (d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d),
        )))
  )
    throw Error("Invalid Web credentials");
  return value;
}

// The authenticated envelope version is independent of installation migrations.
// A sealed null explicitly represents a new or administratively reset account.
const header = Buffer.from("CWAE1");
function seal(key: Buffer, value: Credentials | null) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const bytes = Buffer.concat([
    cipher.update(JSON.stringify(value)),
    cipher.final(),
  ]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), bytes]);
}
function decode(key: Buffer, bytes: Buffer): Credentials | null {
  if (bytes.length < 34 || !bytes.subarray(0, 5).equals(header))
    throw Error("Invalid credential envelope");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(5, 17));
  cipher.setAAD(header);
  cipher.setAuthTag(bytes.subarray(17, 33));
  let plain: Buffer;
  try {
    plain = Buffer.concat([cipher.update(bytes.subarray(33)), cipher.final()]);
  } catch {
    throw Error(
      "Cannot authenticate Web credentials. Check the key and encrypted file.",
    );
  }
  const value = JSON.parse(plain.toString());
  return value === null ? null : validate(value);
}

export async function openAuthStorage() {
  const { directory, metadata, external, keyFile } = authPaths();
  const file = path.join(directory, "credentials.enc");
  const legacy = path.join(directory, "credentials.json");
  if (directory === metadata)
    throw Error(
      "Separate authentication and migration directories are required",
    );
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  async function loadKey(create: boolean) {
    let key = await readOptional(keyFile);
    if (!key) {
      if (!create || external) throw Error("Missing Web authentication key");
      await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
      key = randomBytes(32);
      await publish(keyFile, key);
      await syncDirectory(directory);
    }
    if (key.length !== 32)
      throw Error("Web authentication key must contain exactly 32 bytes");
    return key;
  }
  await migrate(metadata, "web-auth", [
    () =>
      exclusive(directory, async () => {
        const bytes = await readOptional(legacy);
        const original = bytes ? validate(JSON.parse(bytes.toString())) : null;
        const encrypted = await readOptional(file);
        const key = await loadKey(!encrypted);
        if (!encrypted) await publish(file, seal(key, original));
        // A retry may find both files. Never overwrite a conflicting account or
        // discard the only usable copy if the mounted key is wrong.
        const restored = decode(key, await fs.readFile(file));
        if (bytes) {
          if (!isDeepStrictEqual(original, restored))
            throw Error("Conflicting Web credential files");
          await fs.unlink(legacy);
          await syncDirectory(directory);
        }
      }),
  ]);
  const key = await loadKey(false);
  if (await readOptional(legacy))
    throw Error("Unexpected legacy credentials after migration");
  const read = async () => decode(key, await fs.readFile(file));
  await read();
  return {
    read,
    update(
      change: (current: Credentials | null) => Promise<Credentials | null>,
    ) {
      return exclusive(directory, async () => {
        // Reload under the lock so simultaneous confirmations, logins and resets
        // cannot consume the same code twice or overwrite a newer account.
        const current = await read();
        const before = JSON.stringify(current);
        const value = await change(current);
        if (JSON.stringify(value) !== before)
          await publish(file, seal(key, value));
        return value;
      });
    },
  };
}
