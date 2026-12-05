import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Secret, TOTP } from "otpauth";
import QRCode from "qrcode";
import { pathAtBase } from "./base-path";
import { authPage } from "./auth-pages";
import { openAuthStorage, type Credentials } from "./auth-storage";
import { sessionStore, digest, type Connection } from "./auth-sessions";

function equal(left: string, right: string) {
  return timingSafeEqual(Buffer.from(digest(left)), Buffer.from(digest(right)));
}
function hash(password: string, salt: string, workFactor = 5): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(
      password,
      Buffer.from(salt, "hex"),
      64,
      { N: 16384, r: 8, p: workFactor },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}
async function matches(account: Credentials, password: unknown) {
  if (typeof password !== "string" || password.length > 1024) return false;
  // Legacy accounts used Node's default p=1. Upgrade only after full verification.
  return timingSafeEqual(
    await hash(password, account.salt, account.workFactor ?? 1),
    Buffer.from(account.hash, "hex"),
  );
}
function acceptedStep(secret: string, code: unknown, last: number) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return undefined;
  const timestamp = Date.now();
  const delta = new TOTP({ secret }).validate({
    token: code,
    timestamp,
    window: 1,
  });
  if (delta === null) return undefined;
  const step = Math.floor(timestamp / 30000) + delta;
  return step > last ? step : undefined;
}
function sameHost(request: IncomingMessage) {
  try {
    return new URL(request.headers.origin ?? "").host === request.headers.host;
  } catch {
    return false;
  }
}
function reject(statusCode = 401): never {
  throw Object.assign(new Error("Web authentication request rejected"), {
    statusCode,
  });
}

export async function installWebAuth(
  app: FastifyInstance,
  basePath: string,
): Promise<(request: IncomingMessage, connection?: Connection) => boolean> {
  const enabled = process.env.CODEX_WEB_AUTH_ENABLED ?? "0";
  if (enabled === "0") return () => true;
  if (enabled !== "1") throw Error("CODEX_WEB_AUTH_ENABLED must be 0 or 1");
  const secure = process.env.CODEX_WEB_AUTH_COOKIE_SECURE ?? "0";
  if (secure !== "0" && secure !== "1")
    throw Error("CODEX_WEB_AUTH_COOKIE_SECURE must be 0 or 1");
  const storage = await openAuthStorage();
  let account = await storage.read();
  const setupCode = account ? undefined : randomBytes(24).toString("base64url");
  if (setupCode) console.log("[web-auth] First-run setup code: " + setupCode);
  const prefix = pathAtBase(basePath, "__auth/");
  const setup = prefix + "setup",
    login = prefix + "login",
    factor = prefix + "authenticator",
    logout = prefix + "logout";
  const sessions = sessionStore(basePath, secure === "1");
  app.addHook("onClose", async () => sessions.clear());
  const failures = new Map<string, { count: number; until: number }>();
  function details(request: FastifyRequest) {
    if (
      !sameHost(request.raw) ||
      request.headers["sec-fetch-site"] === "cross-site"
    )
      reject(403);
    const now = Date.now();
    for (const [address, entry] of failures)
      if (entry.until <= now) failures.delete(address);
    const count = failures.get(request.ip)?.count ?? 0;
    if (count >= 5) reject(429);
    failures.set(request.ip, { count: count + 1, until: now + 60000 });
    return (request.body ?? {}) as Record<string, unknown>;
  }
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const route = request.routeOptions.url;
    if (route === setup || route === login) return;
    if (sessions.find(request.headers.cookie)) {
      if (route === pathAtBase(basePath, "__backend/status/events"))
        sessions.bind(request.headers.cookie, reply.raw);
      return;
    }
    if (
      request.method === "GET" &&
      request.headers.accept?.includes("text/html")
    )
      return reply.redirect(account ? login : setup);
    return reply.code(401).send({ error: "Authentication required" });
  });
  app.get(setup, async (_, reply) =>
    account
      ? reply.redirect(login)
      : reply.type("text/html").send(authPage("setup")),
  );
  app.post(setup, async (request, reply) => {
    if (account) reject(409);
    const { username, password, code } = details(request);
    if (
      !setupCode ||
      typeof code !== "string" ||
      !equal(code, setupCode) ||
      typeof username !== "string" ||
      !username.length ||
      username.length > 64 ||
      typeof password !== "string" ||
      password.length < 12 ||
      password.length > 1024
    )
      reject(400);
    const salt = randomBytes(16).toString("hex");
    account = await storage.update(async (current) => {
      if (current) reject(409);
      return {
        username,
        salt,
        hash: (await hash(password, salt)).toString("hex"),
        workFactor: 5,
      };
    });
    failures.delete(request.ip);
    sessions.issue(reply);
    return { ok: true };
  });
  app.get(login, async (_, reply) =>
    account
      ? reply.type("text/html").send(authPage("login", !!account.totp))
      : reply.redirect(setup),
  );
  app.post(login, async (request, reply) => {
    if (!account) reject(409);
    const { username, password, otp } = details(request);
    const verified = await storage.update(async (current) => {
      if (
        !current ||
        typeof password !== "string" ||
        !(await matches(current, password)) ||
        typeof username !== "string" ||
        !equal(username, current.username)
      )
        reject();
      if (current.totp) {
        const step = acceptedStep(
          current.totp.secret,
          otp,
          current.totp.lastStep,
        );
        if (step !== undefined) current.totp.lastStep = step;
        else {
          const index =
            typeof otp === "string"
              ? current.totp.recovery.indexOf(digest(otp))
              : -1;
          if (index < 0) reject();
          current.totp.recovery.splice(index, 1);
        }
      }
      if (!current.workFactor) {
        current.hash = (await hash(password, current.salt)).toString("hex");
        current.workFactor = 5;
      }
      return current;
    });
    // A concurrent enrollment may have invalidated password-only sessions.
    if (account.totp && !verified?.totp) reject();
    account = verified;
    failures.delete(request.ip);
    sessions.issue(reply);
    return { ok: true };
  });
  // An unconfirmed seed is short-lived, bound to this browser and never logged.
  let pending: { id: string; secret: string; until: number } | undefined;
  app.get(factor, async (_, reply) =>
    account?.totp
      ? reply.redirect(basePath)
      : reply.type("text/html").send(authPage("authenticator")),
  );
  app.post(factor, async (request, reply) => {
    const id = sessions.find(request.headers.cookie);
    if (!id) reject();
    const body = details(request);
    if (body.action === "begin") {
      if (!account || account.totp) reject(409);
      if (!(await matches(account, body.password))) reject();
      const generator = new TOTP({
        issuer: "Codex Web",
        label: account.username,
        secret: new Secret({ size: 20 }),
      });
      const secret = generator.secret.base32;
      pending = { id, secret, until: Date.now() + 300000 };
      failures.delete(request.ip);
      return { secret, qr: await QRCode.toDataURL(generator.toString()) };
    }
    const enrollment = pending;
    if (
      body.action !== "confirm" ||
      !enrollment ||
      enrollment.id !== id ||
      enrollment.until <= Date.now()
    )
      reject(400);
    const lastStep = acceptedStep(enrollment.secret, body.code, -1);
    if (lastStep === undefined) reject(400);
    pending = undefined;
    const recovery = Array.from({ length: 8 }, () =>
      randomBytes(12).toString("hex"),
    );
    account = await storage.update(async (current) => {
      if (!current || current.totp || !sessions.find(request.headers.cookie))
        reject(409);
      return {
        ...current,
        totp: {
          secret: enrollment.secret,
          lastStep,
          recovery: recovery.map(digest),
        },
      };
    });
    sessions.clear();
    sessions.issue(reply);
    failures.delete(request.ip);
    return { recovery };
  });
  app.post(logout, async (request, reply) => {
    if (
      !sameHost(request.raw) ||
      request.headers["sec-fetch-site"] === "cross-site"
    )
      reject(403);
    sessions.logout(request.headers.cookie, reply);
    return { ok: true };
  });
  // The Desktop profile menu has its own ChatGPT logout. Supply separate
  // Web actions only to authenticated pages, using the configured base path.
  app.get(prefix + "menu.js", async (_, reply) =>
    reply.type("text/javascript").send(`(() => {
      const german = navigator.language.startsWith("de");
      const actions = [];
      if (${!account?.totp}) actions.push({
        id: "enroll",
        label: german ? "Authenticator einrichten" : "Enable authenticator",
        run: () => location.assign(${JSON.stringify(factor)})
      });
      actions.push({
        id: "logout",
        label: german ? "Von Codex Web abmelden" : "Sign out of Codex Web",
        async run() {
          try {
            const response = await fetch(${JSON.stringify(logout)}, {method: "POST"});
            if (response.ok || response.status === 401) {
              location.replace(${JSON.stringify(login)});
              return;
            }
          } catch {
            // Keep the current page open when the server cannot confirm logout.
          }
          alert(german ? "Abmeldung fehlgeschlagen. Bitte erneut versuchen." :
            "Could not sign out. Please try again.");
        }
      });
      window.__CODEX_WEB_AUTH_ACTIONS__ = actions;
    })()`),
  );
  return (request, connection) =>
    sameHost(request) &&
    (connection
      ? sessions.bind(request.headers.cookie, connection)
      : !!sessions.find(request.headers.cookie));
}
