import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import send from "@fastify/send";
import type { FastifyInstance } from "fastify";
import { authPaths } from "./auth-storage";

// Keep media ranges working without exposing private Web state through workspace
// links. On Linux serve the descriptor we checked, even if the path is replaced.
export function installFilePreviews(app: FastifyInstance, prefix: string) {
  const { directory, keyFile, metadata } = authPaths();
  app.get<{ Params: { "*": string } }>(prefix + "*", async (request, reply) => {
    const requested = path.resolve("/", request.params["*"]);
    let handle: fs.FileHandle | undefined;
    try {
      const canonical = await fs.realpath(requested);
      const blocked = await Promise.all(
        [directory, keyFile, metadata, "/proc", "/sys", "/dev"].map(
          async (p) => {
            try {
              return await fs.realpath(p);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return p;
              throw error;
            }
          },
        ),
      );
      const hidden = (file: string) =>
        blocked.some((p) => file === p || file.startsWith(p + path.sep));
      if (hidden(requested) || hidden(canonical)) return reply.code(404).send();
      handle = await fs.open(
        canonical,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      const stat = await handle.stat();
      const source =
        process.platform === "linux" ? "/proc/self/fd/" + handle.fd : canonical;
      const verified = await fs.realpath(source);
      if (!stat.isFile() || hidden(verified)) return reply.code(404).send();
      const key = await fs
        .stat(keyFile)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      if (key && key.dev === stat.dev && key.ino === stat.ino)
        return reply.code(404).send();
      const result = await send(
        request.raw,
        encodeURIComponent(path.basename(source)),
        {
          root: path.dirname(source),
          dotfiles: "allow",
          contentType: false,
          cacheControl: false,
        },
      );
      const held = handle;
      const close = () => {
        void held.close();
      };
      result.stream.once("close", close);
      reply.raw.once("close", close);
      handle = undefined;
      reply
        .header("Content-Security-Policy", "sandbox")
        .header("X-Content-Type-Options", "nosniff");
      return reply
        .headers(result.headers)
        .type(send.mime.getType(verified) || "application/octet-stream")
        .code(result.statusCode)
        .send(result.stream);
    } catch (error) {
      if (
        ["ENOENT", "EACCES", "ENOTDIR", "ELOOP", "EPERM"].includes(
          (error as NodeJS.ErrnoException).code || "",
        )
      )
        return reply.code(404).send();
      throw error;
    } finally {
      await handle?.close();
    }
  });
}
