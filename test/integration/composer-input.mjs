import assert from "node:assert/strict";
import { until } from "./support.mjs";

// Exercise the bundled renderer's event handlers. A direct upload to the Web
// route would miss an upstream change to the editor or its file path probe.
export async function attachImage(page, composer, mode) {
  await composer.focus();
  const color = {
    paste: [210, 30, 60],
    drop: [20, 180, 90],
    picker: [30, 60, 220],
  }[mode];
  const thumbnails = page
    .locator(
      'img[alt="User attachment"], img[alt$=".png"], img[src^="data:image/"], img[src^="blob:"]',
    )
    .filter({ visible: true });
  const initial = await thumbnails.count();
  const png = await composer.evaluate(
    async (editor, { mode, color }) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const context = canvas.getContext("2d");
      context.fillStyle = `rgb(${color.join(",")})`;
      context.fillRect(0, 0, 64, 64);
      if (mode === "picker") return canvas.toDataURL().split(",")[1];
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const data = new DataTransfer();
      data.items.add(new File([blob], mode + ".png", { type: "image/png" }));
      const options = { bubbles: true, cancelable: true };
      if (mode === "paste") {
        editor.dispatchEvent(
          new ClipboardEvent("paste", { ...options, clipboardData: data }),
        );
      } else {
        const box = editor.getBoundingClientRect();
        for (const type of ["dragenter", "dragover", "drop"]) {
          editor.dispatchEvent(
            new DragEvent(type, {
              ...options,
              dataTransfer: data,
              clientX: box.left + box.width / 2,
              clientY: box.top + box.height / 2,
            }),
          );
        }
      }
    },
    { mode, color },
  );
  if (mode === "picker") {
    await page
      .getByRole("button", { name: "Add files and more", exact: true })
      .click();
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser"),
      page
        .getByText(/^(Files and folders|Add photos)$/)
        .filter({ visible: true })
        .first()
        .click(),
    ]);
    await picker.setFiles({
      name: "picker.png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    });
  }
  await until(
    async () => (await thumbnails.count()) > initial,
    `${mode} image preview`,
  );
  return color;
}

export async function checkModelImage(page, request, color) {
  const images = request.input
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .filter((part) => part.type === "input_image");
  assert.equal(
    images.length,
    1,
    "one image reaches the CLI's local model endpoint",
  );
  assert.match(images[0].image_url, /^data:image\/[^;]+;base64,/);
  // CLI builds may transcode the image. Compare the decoded center pixel
  // with a small tolerance for JPEG instead of comparing encoded bytes.
  const pixel = await page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const context = document.createElement("canvas").getContext("2d");
    context.drawImage(image, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  }, images[0].image_url);
  assert.ok(
    color.every((v, i) => Math.abs(pixel[i] - v) < 8),
    `unexpected model image color ${pixel}`,
  );
}

// Only the approval RPC is synthetic. The current thread and turn, proxy,
// Desktop dialog and decision all use their normal protocol. Consume the
// answer here so an approval can never execute a command on the CLI.
export function commandApproval(expected) {
  const id = 8765403;
  const decisions = [];
  let active;
  const held = [];
  return {
    outgoing(message, client) {
      if (message.method || message.id !== id) return false;
      decisions.push(message.result?.decision);
      client.send(
        JSON.stringify({
          method: "serverRequest/resolved",
          params: { threadId: active.threadId, requestId: id },
        }),
      );
      for (const raw of held.splice(0)) client.send(raw);
      return true;
    },
    incoming(message, client, raw) {
      if (!active && message.method === "turn/started") {
        const { threadId, turn } = message.params;
        active = { threadId, turnId: turn.id };
        client.send(raw);
        client.send(
          JSON.stringify({
            id,
            method: "item/commandExecution/requestApproval",
            params: {
              ...active,
              itemId: "ci-command",
              startedAtMs: Date.now(),
              command: "pwd",
              cwd: "/tmp",
              commandActions: [{ type: "unknown", command: "pwd" }],
            },
          }),
        );
        return true;
      }
      // Preserve the turn until the user can answer, even with instant SSE.
      // Other JSON-RPC replies must still pass through to render the dialog.
      if (
        active &&
        !decisions.length &&
        message.method &&
        message.id == null &&
        message.params?.threadId === active.threadId
      ) {
        held.push(raw);
        return true;
      }
      return false;
    },
    async answer(page) {
      const button = page.getByRole("button", {
        name: expected === "accept" ? /^Allow once/ : /^Deny/,
      });
      await button.click();
      await until(() => decisions.length, "approval reply from Desktop");
      assert.deepEqual(decisions, [expected]);
      await button.waitFor({ state: "hidden" });
    },
  };
}

export async function backgroundAndRestore(page) {
  // Headless Chromium keeps tabs visible. Simulate the OS visibility signal
  // and observe Desktop's actual focus protocol on both sides of the switch.
  await page.bringToFront();
  await page.evaluate(() => {
    window.ciFocus = [];
    window.addEventListener("message", ({ data }) => {
      if (data?.type === "electron-window-focus-changed")
        window.ciFocus.push(data.isFocused);
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => window.ciFocus.includes(false));
  await page.evaluate(() => {
    window.ciFocus.length = 0;
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => window.ciFocus.includes(true));
}
