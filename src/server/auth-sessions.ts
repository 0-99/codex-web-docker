import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";

export type Connection = {
  once(event: "close", listener: () => void): unknown;
  destroy(): unknown;
};
export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const name = "codex_web_session";

export function sessionStore(
  basePath: string,
  secure: boolean,
  duration = 12 * 60 * 60 * 1000,
) {
  const attributes =
    "Path=" +
    basePath +
    "; HttpOnly; SameSite=Lax" +
    (secure ? "; Secure" : "");
  const sessions = new Map<
    string,
    { expires: number; timer: NodeJS.Timeout; connections: Set<Connection> }
  >();
  function revoke(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    // An upgraded socket and an SSE stream can outlive the browser cookie.
    for (const connection of session.connections) connection.destroy();
  }
  function find(cookie?: string) {
    const token = cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(name + "="))
      ?.slice(name.length + 1);
    if (!token || !/^[\w-]{43}$/.test(token)) return undefined;
    const id = digest(token);
    const session = sessions.get(id);
    if (!session) return undefined;
    if (session.expires <= Date.now()) {
      revoke(id);
      return undefined;
    }
    return id;
  }
  return {
    find,
    clear() {
      for (const id of sessions.keys()) revoke(id);
    },
    issue(reply: FastifyReply) {
      const token = randomBytes(32).toString("base64url");
      const id = digest(token);
      const timer = setTimeout(() => revoke(id), duration).unref();
      sessions.set(id, {
        expires: Date.now() + duration,
        timer,
        connections: new Set(),
      });
      reply.header(
        "Set-Cookie",
        name +
          "=" +
          token +
          "; " +
          attributes +
          "; Max-Age=" +
          Math.floor(duration / 1000),
      );
    },
    logout(cookie: string | undefined, reply: FastifyReply) {
      const id = find(cookie);
      if (id) revoke(id);
      reply.header("Set-Cookie", name + "=; " + attributes + "; Max-Age=0");
    },
    bind(cookie: string | undefined, connection: Connection) {
      const id = find(cookie);
      if (!id) return false;
      const connections = sessions.get(id)!.connections;
      connections.add(connection);
      connection.once("close", () => connections.delete(connection));
      return true;
    },
  };
}
