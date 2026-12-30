import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { backgroundAndRestore } from "./composer-input.mjs";
import electron from "../../src/server/electron/index.js";
import { startIpcBridgeServer } from "../../src/server/main.js";

// Run Desktop's own progress request without booting an authenticated host.
// Both project and regular conversations use this transport after obtaining
// an upload URL. Replace only the destination with a loopback blob store.
async function checkChatGptUploads(t, page, choose, selection) {
  const bundle = await fs.readFile(
    "scratch/asar/.vite/build/early-bootstrap-916-acea3364d7c16253.js",
    "utf8",
  );
  const method = bundle.match(
    /^        performProgressRequest\(\{[\s\S]*?^        \}$/m,
  );
  assert.ok(method, "Review Desktop's upload transport after an upgrade");
  const host = Function(`return ({${method[0]}})`)();
  host.options = { applicationNetwork: electron.net };

  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([
      req.method,
      req.headers["content-type"],
      Buffer.concat(chunks),
    ]);
    res.writeHead(201);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const png = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      return canvas.toDataURL().split(",")[1];
    }),
    "base64",
  );
  const picked = [
    { name: "test.png", mimeType: "image/png", buffer: png },
    { name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("Grüße") },
  ];
  await (await choose({})).setFiles(picked);
  const files = await selection();
  t.after(() => Promise.all(files.map((file) => fs.unlink(file.fsPath))));
  assert.deepEqual(
    files.map((file) => file.label),
    picked.map((file) => file.name),
  );

  // Pasted images have no native path. Model the renderer's byte fallback
  // separately from the picker, which returns Web-host file descriptors.
  const pasted = await page.evaluate(
    async (bytes) => {
      const data = new DataTransfer();
      data.items.add(
        new File([new Uint8Array(bytes)], "paste.png", { type: "image/png" }),
      );
      const event = new ClipboardEvent("paste", { clipboardData: data });
      const file = event.clipboardData.files[0];
      if (window.electronBridge.getPathForFile(file) !== null)
        throw new Error("Unexpected native clipboard path");
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    },
    [...png],
  );

  const bodies = await Promise.all(
    files.map((file) => fs.readFile(file.fsPath)),
  );
  bodies.push(Buffer.from(pasted));
  for (const [index, body] of bodies.entries()) {
    const { mimeType, buffer } = picked[index] ?? picked[0];
    const progress = [];
    const response = await host.performProgressRequest({
      resolvedUrl: `http://127.0.0.1:${server.address().port}/blob`,
      method: "PUT",
      body: new Uint8Array(body),
      headers: { "Content-Type": mimeType },
      signal: new AbortController().signal,
      onUploadProgress: (event) => progress.push(event),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(received[index], ["PUT", mimeType, buffer]);
    assert.deepEqual(progress.at(-1), {
      loaded: buffer.length,
      total: buffer.length,
    });
  }
  assert.equal(received.length, 3);
}

// Exercise the shipped preload with the actual upload and preview routes.
// Keep the browser local and isolate the service from onboarding and the CLI.
// runtime-image.mjs separately exercises the real composer's menu wiring.
for (const basePath of ["/", "/ci/nested/"]) {
  test(
    `Desktop attachments and previews below ${basePath}`,
    { timeout: 30000 },
    async (t) => {
      const app = await startIpcBridgeServer(
        { basePath, host: "127.0.0.1", port: 0 },
        { startMainApp: false },
      );
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-preview-"));
      const home = process.env.HOME;
      // Directory requests are dispatched only for registered renderers.
      globalThis.__codexElectronIpcBridge.setRendererWindowFactory(
        async () => new electron.BrowserWindow({ show: false }),
      );
      let browser;
      t.after(async () => {
        if (home === undefined) delete process.env.HOME;
        else process.env.HOME = home;
        await browser?.close();
        await app.close();
        await fs.rm(dir, { recursive: true, force: true });
      });
      const base = `http://127.0.0.1:${app.server.address().port}${basePath}`;
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      });
      process.env.HOME = dir;
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const uploads = [];
      await page.route("**/*", (route) => {
        const url = route.request().url();
        if (!url.startsWith(base)) return route.abort();
        if (url === base + "__backend/upload") uploads.push(url);
        return route.continue();
      });
      // Start on a real loopback response so Chromium classifies the
      // WebSocket and the test document in the same network address space.
      await page.goto(base + "manifest.json");
      await page.evaluate(
        (url) => history.replaceState(null, "", url),
        base + "thread/example",
      );
      await page.setContent(`<base href="${basePath}"><button>Pick</button>
        <script type="module" src="assets/preload.js"></script>`);
      await backgroundAndRestore(page);
      // The renderer probes dropped files for a native path before choosing
      // the browser byte-transfer fallback. Chromium never exposes that path.
      assert.equal(
        await page.evaluate(() =>
          window.electronBridge.getPathForFile(new File(["ci"], "drop.png")),
        ),
        null,
      );
      await page.evaluate(async () => {
        // Use Desktop's own callable RPC stub. A plain object here would
        // hide a service override that only recognizes typeof "object".
        const { __webpack_modules__: modules } = await import(
          new URL("assets/async/230294.1ef19c7d5b.js", document.baseURI).href
        );
        const rpc = {};
        modules.ZG9f({}, rpc, {
          d: (target, _, values) => Object.assign(target, values),
        });
        class Attachments extends rpc.TF {
          pickFiles() {
            throw new Error("native picker reached");
          }
          countFolderFiles() {
            return 7;
          }
        }
        const host = new rpc.AX(new Attachments());
        const { fileAttachments } =
          window.__ELECTRON_SHIM__.withBrowserServices({
            fileAttachments: host,
          });
        if ((await fileAttachments.countFolderFiles()) !== 7)
          throw new Error("lost host service");
        if (fileAttachments === host)
          throw new Error("native picker not replaced");
        document.querySelector("button").onclick = () => {
          window.selection = fileAttachments.pickFiles(window.options);
        };
      });
      const click = async (options) => {
        await page.evaluate((value) => {
          window.options = value;
        }, options);
        await page.getByText("Pick", { exact: true }).click();
      };
      const choose = async (options) => {
        const [picker] = await Promise.all([
          page.waitForEvent("filechooser"),
          click(options),
        ]);
        return picker;
      };
      const selection = () => page.evaluate(() => window.selection);

      const image = await choose({ imagesOnly: true, allowMultiple: false });
      assert.equal(image.isMultiple(), false);
      assert.equal(await image.element().getAttribute("accept"), "image/*");
      await image.element().dispatchEvent("cancel");
      assert.deepEqual(await selection(), []);
      assert.equal(await page.locator('input[type="file"]').count(), 0);

      await click({ kind: "directory" });
      const dialog = page.getByRole("dialog", { name: "Select folder" });
      await dialog.waitFor();
      await page.keyboard.press("Escape");
      assert.deepEqual(await selection(), []);
      await click({ kind: "directory" });
      await dialog
        .getByRole("button", { name: "Select folder", exact: true })
        .click();
      assert.deepEqual(await selection(), [
        { label: path.basename(dir), fsPath: dir, path: dir + "/" },
      ]);
      assert.equal(uploads.length, 0);

      // Reject the failed selection and leave the next one usable.
      await page.route(
        base + "__backend/upload",
        (route) => route.fulfill({ status: 413 }),
        { times: 1 },
      );
      const rejected = await choose({});
      const failure = page.evaluate(() =>
        window.selection.catch((error) => error.message),
      );
      await rejected.setFiles({
        name: "rejected.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("x"),
      });
      assert.match(await failure, /Upload failed: 413/);

      const picker = await choose({ acceptedFileExtensions: ["txt", ".md"] });
      assert.equal(picker.isMultiple(), true);
      assert.equal(await picker.element().getAttribute("accept"), ".txt,.md");
      await picker.setFiles(
        ["first", "second"].map((text) => ({
          name: "same.txt",
          mimeType: "text/plain",
          buffer: Buffer.from(text),
        })),
      );
      const files = await selection();
      assert.equal(uploads.length, 1);
      assert.equal(files.length, 2);
      assert.notEqual(files[0].fsPath, files[1].fsPath);
      for (const [index, file] of files.entries()) {
        assert.equal(file.label, "same.txt");
        assert.equal(file.path, file.fsPath);
        assert.equal(
          await fs.readFile(file.fsPath, "utf8"),
          ["first", "second"][index],
        );
        await fs.unlink(file.fsPath);
      }

      await checkChatGptUploads(t, page, choose, selection);

      // Desktop classifies picker results by fsPath before consulting the
      // display label. Exercise its shipped classifier so a format change in
      // either project is visible during upgrades.
      const extensions = ["png", "jpg", "jpeg", "gif", "webp"];
      const mixed = await choose({});
      await mixed.setFiles(
        [...extensions, "html", "svg"].map((ext) => ({
          name: "private-name." + ext.toUpperCase(),
          mimeType: "application/octet-stream",
          buffer: Buffer.from("classification only"),
        })),
      );
      const paths = (await selection()).map((file) => file.fsPath);
      try {
        const classified = await page.evaluate(async (paths) => {
          const { __webpack_modules__: modules } = await import(
            new URL("assets/async/186717.f64aa26a00.js", document.baseURI).href
          );
          const formats = {};
          modules.Ymp9({}, formats, {
            d: (target, _, values) => Object.assign(target, values),
          });
          return { supported: formats.h8, images: paths.map(formats.DE) };
        }, paths);
        assert.deepEqual(
          classified.supported.sort(),
          extensions.slice().sort(),
        );
        assert.deepEqual(classified.images, [
          ...extensions.map(() => true),
          false,
          false,
        ]);
        assert.deepEqual(
          paths.map((file) => path.extname(file)),
          [...extensions.map((ext) => "." + ext), "", ""],
        );
        for (const file of paths) assert.doesNotMatch(file, /private-name/);
      } finally {
        await Promise.all(paths.map((file) => fs.unlink(file)));
      }

      // A host-local path is unusable in the companion CLI container. Only
      // the browser's temporary images should switch to inline transport.
      const inputs = await page.evaluate(async (uploadedPath) => {
        const { __webpack_modules__: modules } = await import(
          new URL("assets/async/448563.6989a96064.js", document.baseURI).href
        );
        const input = {};
        modules.OoLr({}, input, {
          d: (target, _, values) => Object.assign(target, values),
        });
        return [
          uploadedPath,
          "/tmp/codex-clipboard-ci.png",
          "/workspace/test.png",
        ].map((localPath) =>
          input.K("data:image/png;base64,AA==", { localPath }),
        );
      }, paths[0]);
      assert.deepEqual(inputs, [
        { type: "image", url: "data:image/png;base64,AA==" },
        { type: "image", url: "data:image/png;base64,AA==" },
        { type: "localImage", path: "/workspace/test.png" },
      ]);

      // Invoke both patched Desktop modules. Stand in only for the path
      // normalizer and the final filename predicate to inspect its exact input.
      const name = path.join(dir, "Grüße #1? 50%.txt");
      await fs.writeFile(name, "preview");
      const result = await page.evaluate(async (name) => {
        const { __webpack_modules__: modules } = await import(
          new URL("assets/async/448563.6989a96064.js", document.baseURI).href
        );
        const load = (id, dependency) => {
          const exports = {};
          const require = () => dependency;
          require.d = (target, _, values) => Object.assign(target, values);
          modules[id]({}, exports, require);
          return exports;
        };
        const format = load("YeiR", { AQ: (s) => s, H7: (s) => s }).B;
        const valid = load("j3z9", { K82: (s) => s === name }).A;
        const url = new URL(format(name), document.baseURI);
        const response = await fetch(url);
        return {
          pathname: url.pathname,
          valid: valid(url.href),
          foreign: valid("https://example.invalid" + url.pathname),
          outside: valid("/other" + url.pathname),
          status: response.status,
          text: await response.text(),
        };
      }, name);
      assert.equal(
        decodeURIComponent(result.pathname),
        basePath + "@fs" + name,
      );
      assert.equal(result.valid, true);
      assert.equal(result.foreign, false);
      assert.equal(result.outside, false);
      assert.equal(result.status, 200);
      assert.equal(result.text, "preview");
    },
  );
}
