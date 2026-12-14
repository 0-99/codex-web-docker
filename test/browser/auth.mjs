import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { chromium } from "playwright";
import { TOTP } from "otpauth";
import { installWebAuth } from "../../src/server/web-auth.js";

test(
  "enroll an authenticator below a subpath and sign back in with a recovery code",
  { timeout: 45000 },
  async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "web-browser-"));
    process.env.CODEX_WEB_AUTH_ENABLED = "1";
    process.env.CODEX_WEB_AUTH_DIR = path.join(root, "auth");
    process.env.CODEX_WEB_MIGRATIONS_DIR = path.join(root, "metadata");
    const app = Fastify();
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    let setup;
    const log = console.log;
    try {
      console.log = (message) => {
        if (message.startsWith("[web-auth]"))
          setup = message.split(": ").at(-1);
      };
      await installWebAuth(app, "/nested/");
    } finally {
      console.log = log;
    }
    app.get("/nested/", (_, reply) =>
      reply
        .type("text/html")
        .send('<body><script src="__auth/menu.js"></script></body>'),
    );
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: JSON.parse(process.env.PLAYWRIGHT_CHROMIUM_ARGS || "[]"),
    });
    const page = await browser.newPage({ locale: "en-US" });
    await page.goto(origin + "/nested/");
    await page.getByLabel("Setup code").fill(setup);
    await page.getByLabel("Username").fill("test");
    await page.getByLabel("Password").fill("example-password");
    await page.getByText("Continue").click();
    // This fixture exercises the server actions below a subpath. The combined
    // image test clicks the actual Desktop profile menu.
    const actions = () =>
      page.evaluate(() => window.__CODEX_WEB_AUTH_ACTIONS__.map((a) => a.id));
    const invoke = (id) =>
      page.evaluate(
        (id) =>
          window.__CODEX_WEB_AUTH_ACTIONS__.find((a) => a.id === id).run(),
        id,
      );
    await page.waitForURL(origin + "/nested/");
    await page.waitForFunction(() => window.__CODEX_WEB_AUTH_ACTIONS__);
    assert.deepEqual(await actions(), ["enroll", "logout"]);
    await invoke("enroll");
    await page.getByLabel("Current password").fill("example-password");
    await page.getByText("Continue").click();
    await page.getByLabel("Verification code").waitFor();
    const secret = await page.locator("code").innerText();
    assert.ok(
      await page.locator("img").evaluate(async (image) => {
        await image.decode();
        return image.naturalWidth > 0;
      }),
    );
    await page
      .getByLabel("Verification code")
      .fill(new TOTP({ secret }).generate());
    await page.getByRole("button", { name: "Enable", exact: true }).click();
    await page.locator("pre").waitFor();
    const recovery = (await page.locator("pre").innerText()).trim().split("\n");
    assert.equal(recovery.length, 8);
    await page.getByText("Return to Codex Web").click();
    await page.waitForURL(origin + "/nested/");
    await page.waitForFunction(() => window.__CODEX_WEB_AUTH_ACTIONS__);
    assert.deepEqual(await actions(), ["logout"]);
    // Give the phone its own cookie jar. A shared context would silently
    // reuse the desktop login and make logout isolation impossible to test.
    const phone = await browser.newPage({
      locale: "en-US",
      isMobile: true,
      hasTouch: true,
      viewport: { width: 393, height: 740 },
    });
    await phone.goto(origin + "/nested/");
    await phone.getByLabel("Username").fill("test");
    await phone.getByLabel("Password").fill("example-password");
    await phone.getByLabel("Authenticator or recovery code").fill(recovery[1]);
    await phone.getByText("Continue").click();
    await phone.waitForURL(origin + "/nested/");
    await phone.waitForFunction(() => window.__CODEX_WEB_AUTH_ACTIONS__);
    await Promise.all([page.reload(), phone.reload()]);
    for (const device of [page, phone])
      await device.waitForFunction(() => window.__CODEX_WEB_AUTH_ACTIONS__);
    await invoke("logout");
    await page.getByLabel("Username").waitFor();
    await phone.reload();
    await phone.waitForFunction(() => window.__CODEX_WEB_AUTH_ACTIONS__);
    assert.equal(phone.url(), origin + "/nested/");
    await page.getByLabel("Username").fill("test");
    await page.getByLabel("Password").fill("example-password");
    await page.getByLabel("Authenticator or recovery code").fill(recovery[0]);
    await page.getByText("Continue").click();
    await page.waitForURL(origin + "/nested/");
    await page.waitForFunction(() => window.__CODEX_WEB_AUTH_ACTIONS__);
    assert.deepEqual(await actions(), ["logout"]);
  },
);
