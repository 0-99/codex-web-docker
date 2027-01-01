import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { appServerFixture, pairingGateway, rpcSocket, until } from "./support.mjs";
import { verifyProjectFolderPicker } from "./project-picker.mjs";

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 });
}

function containerState(name) {
  return JSON.parse(docker(["inspect", name]))[0].State;
}

function safeWebDiagnostics(name) {
  const result = spawnSync("docker", ["logs", "--tail", "200", name], { encoding: "utf8", timeout: 30_000 });
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .split("\n")
    .filter((line) => /rpc method=|spawn (gh|git) ENOENT|\[optional-tool\]|IPC bridge listening/.test(line))
    .slice(-20);
}

function safeRpcTrace(name) {
  const result = spawnSync("docker", ["exec", name, "tail", "-n", "40", "/home/node/.codex/rpc-trace.log"], { encoding: "utf8", timeout: 30_000 });
  return result.status === 0 ? result.stdout.trim().split("\n") : [];
}

function rpcCount(gateway, method) {
  return gateway.traffic.filter(
    ({ direction, message }) => direction === "request" && message.method === method,
  ).length;
}

// Scope the trace to the sidebar click, not the earlier successful load.
function summarizeSidebarRpc(traffic, expectedThreadId, since) {
  return traffic.flatMap((entry, index) => {
    const { direction, message, at } = entry;
    if (direction !== "request" || !message.method?.startsWith("thread/")) return [];
    const reply = message.id === undefined ? undefined : traffic.slice(index + 1).find(
      (candidate) => candidate.direction === "response" && candidate.message.id === message.id,
    );
    const result = reply?.message.result;
    return [{
      method: message.method,
      afterClickMs: at - since,
      expectedThread: typeof message.params?.threadId === "string"
        ? message.params.threadId === expectedThreadId : null,
      responseMs: reply ? reply.at - at : null,
      errorCode: reply?.message.error?.code ?? null,
      resultKeys: result && typeof result === "object" ? Object.keys(result) : [],
      // The isolated model emits this marker; never log raw RPC response bodies.
      containsSavedReply: reply ? JSON.stringify(result ?? null).includes("CI assistant response 1") : null,
    }];
  });
}

function listedThreadIds(listing) {
  const rows = listing.data ?? listing.threads;
  assert.ok(Array.isArray(rows), `Unexpected thread/list shape: ${Object.keys(listing).join(",")}`);
  return new Set(rows.map((thread) => thread.id));
}

// A fresh Web profile can show onboarding or a model promotion again after
// navigation. Dismiss it through real controls; forcing the chat click would
// conceal the modal and stop exercising normal browser interaction.
async function dismissDialogs(page) {
  for (let step = 0; step < 8; step++) {
    const overlay = page.locator('.codex-dialog-overlay[data-state="open"]').first();
    if (!(await overlay.isVisible())) return;
    const keepModel = page.getByRole("button", {
      name: "Continue with current model", exact: true,
    });
    const skip = page.getByRole("button", {
      name: /^(Skip|Skip setup|Skip for now|Not now|Maybe later|Close)$/i,
    }).last();
    // The locator handler owns this promotion. A manual click here would
    // trigger that handler first, then wait on the button it just removed.
    // The next real sidebar/composer action lets the handler dismiss it once.
    if (await keepModel.isVisible()) return;
    else if (await skip.isVisible()) await skip.click();
    else await page.keyboard.press("Escape");
  }
}

async function finishOnboarding(page, mainVisible) {
  const skip = page.getByRole("button", { name: /^(Skip|Skip setup|Skip for now|Not now)$/i }).last();
  for (let step = 0; step < 8; step++) {
    // A missing Skip button can mean an asynchronous transition, not a ready
    // application. Wait for the next optional step or the actual main surface.
    await until(async () => {
      await dismissDialogs(page);
      return (await mainVisible()) || (await skip.isVisible());
    }, "next onboarding step or main surface", 60_000);
    if (await mainVisible()) return;
    const heading = page.getByRole("heading", { level: 1 }).first();
    const previousHeading = await heading.textContent();
    await skip.click();
    await until(async () =>
      (await mainVisible()) || !(await skip.isVisible()) ||
      (await heading.textContent().catch(() => null)) !== previousHeading,
    "onboarding step changes", 15_000);
  }
  throw new Error("Optional onboarding did not reach the main surface");
}

const externalLink = "https://external-link.invalid/ci-link";
const externalLinkLabel = "CI external link";

const coldStarts = Number(process.env.CODEX_TEST_RUNTIME_COLD_STARTS ?? 1);
assert.ok(Number.isInteger(coldStarts) && coldStarts >= 1 && coldStarts <= 5);

// Fresh homes and browser contexts expose startup ordering that a reused,
// already-onboarded profile would conceal.
for (let coldStart = 1; coldStart <= coldStarts; coldStart++) {
  test(`built Web runtime opens a saved chat and creates exactly one new chat (cold start ${coldStart})`,
    { timeout: 240_000 }, (t) => verifyRuntime(t, coldStart));
}

async function verifyRuntime(t, coldStart) {
  assert.equal(process.env.CODEX_TEST_NETWORK_ISOLATED, "1");
  const image = process.env.CODEX_TEST_WEB_IMAGE_REF;
  const anchor = process.env.CODEX_TEST_NETWORK_CONTAINER;
  assert.ok(image && anchor, "Set the built Web image and isolated network anchor");
  // A real CLI MCP handshake that exceeds its startup deadline must not leave
  // either chat permanently pending after the thread RPC completes.
  const server = await appServerFixture(t, {
    slowMcp: true,
    firstResponseSuffix: coldStart === 1 ? `\n\n[${externalLinkLabel}](${externalLink})` : "",
  });
  const gateway = await pairingGateway(t, server, {
    // Match the observed slow start window while retaining real CLI replies.
    delayMethods: { "thread/start": 25_000, "thread/read": 500 },
  });
  const seedSocket = await server.connect();
  server.cleanup(() => seedSocket.terminate());
  const seed = rpcSocket(seedSocket);
  await seed.call("initialize", {
    clientInfo: { name: "codex-web-runtime-ci", version: "1" },
    capabilities: { experimentalApi: true },
  });
  seed.notify("initialized");
  const started = await seed.call("thread/start", {
    cwd: server.workspace,
    model: "ci-model",
    modelProvider: "ci",
    approvalPolicy: "never",
    sandbox: "read-only",
  });
  const threadId = started.thread.id;
  const firstTurn = await seed.call("turn/start", {
    threadId,
    input: [{ type: "text", text: "Create the saved CI conversation.", text_elements: [] }],
  });
  await until(
    () => seed.messages.some((message) => message.method === "turn/completed" && message.params.turn.id === firstTurn.turn.id),
    "seeded turn completion",
    60_000,
  );
  await until(() => /ci_unresponsive/.test(server.log()), "MCP timeout diagnostic", 15_000);
  const initialThreads = listedThreadIds(await seed.call("thread/list", {}));

  // The Web image has its own synthetic home. It sees the shared workspace and
  // the local RPC gateway socket, never the CLI's home or authentication file.
  const webHome = await fs.mkdtemp(path.join(os.tmpdir(), "codex-web-runtime-"));
  server.cleanup(async () => {
    // The image's UID 1000 can create private subdirectories that the runner
    // UID cannot traverse. Restore permissions inside an isolated root helper.
    docker([
      "run", "--rm", "--pull=never", "--network", "none", "--user", "0",
      "--mount", `type=bind,src=${webHome},dst=/cleanup`,
      "--mount", `type=bind,src=${server.workspace},dst=/workspace-cleanup`,
      "--entrypoint", "/bin/sh", image, "-ec", "chmod -R 777 /cleanup /workspace-cleanup",
    ]);
    await fs.rm(webHome, { recursive: true, force: true });
  });
  await fs.chmod(webHome, 0o777);
  await fs.writeFile(
    path.join(webHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "ci-local-test-key" }),
  );
  await fs.chmod(server.workspace, 0o777);
  await fs.chmod(gateway.directory, 0o711);
  await fs.chmod(gateway.socketPath, 0o777);
  const name = `codex-ci-web-${process.pid}`;
  docker([
    "run", "--detach", "--name", name, "--pull=never",
    "--network", `container:${anchor}`,
    "--mount", `type=bind,src=${webHome},dst=/home/node/.codex`,
    "--mount", `type=bind,src=${server.workspace},dst=${server.workspace}`,
    "--mount", `type=bind,src=${server.workspace},dst=/home/node/Documents/Codex`,
    "--mount", `type=bind,src=${server.workspace},dst=/workspace`,
    "--mount", `type=bind,src=${gateway.directory},dst=${gateway.directory}`,
    "--env", `CODEX_APP_SERVER_URL=${gateway.endpoint}`,
    "--env", "CODEX_HOME=/home/node/.codex",
    "--env", "CODEX_WEB_USER_DATA_DIR=/home/node/.codex",
    "--env", "CODEX_WEB_BASE_PATH=/ci/nested/",
    "--env", "CODEX_WEB_DISABLE_INTERNAL_APP_MCP=1",
    "--env", "CODEX_WEB_RPC_TRACE_FILE=/home/node/.codex/rpc-trace.log",
    "--env", "CODEX_APP_SERVER_RPC_SLOW_MS=2000",
    "--env", "CODEX_APP_SERVER_RETRY_DELAYS_MS=100",
    image,
  ]);
  server.cleanup(() => docker(["rm", "--force", name]));
  const initialPid = containerState(name).Pid;
  assert.ok(initialPid > 0);
  const base = "http://127.0.0.1:8214/ci/nested/";
  await until(async () => {
    const state = containerState(name);
    assert.equal(state.Running, true, `Web container exited with ${state.ExitCode}; ${safeWebDiagnostics(name).join(" | ")}`);
    try {
      return (await fetch(base)).ok;
    } catch {
      return false;
    }
  }, "built Web runtime endpoint", 45_000);
  // Exercise the image default without passing upload settings in Compose.
  docker(["exec", name, "/bin/sh", "-ec", "test -d /workspace/.codex-web-internal/.uploads"]);

  const browser = await chromium.launch({ headless: true });
  server.cleanup(() => browser.close());
  // Give this positive profile an explicit locale. The modified-preload picker
  // control creates its own context so it starts with independent browser state.
  const context = await browser.newContext({ locale: "en-US" });
  if (coldStart === 1) await context.route("**/579485.015c552ac7.js", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    // Pause only the real wizard's final asynchronous transition. This gives
    // the old test's premature navigation a deterministic reproduction without
    // changing authentication, onboarding decisions, routes or CLI responses.
    const marker = "e.get(h.zG)!==d||";
    assert.equal(source.split(marker).length, 2, "locate pinned Desktop onboarding completion");
    await route.fulfill({
      response,
      body: source.replace(marker, `
        if (a != null && p === en.bJ.Complete && !window.__CODEX_CI_PAUSED_ONCE__) {
          window.__CODEX_CI_PAUSED_ONCE__ = true;
          await new Promise(resolve => {
            const deadline = setTimeout(() => {
              window.__CODEX_CI_PAUSE_EXPIRED__ = true;
              resolve();
            }, 15000);
            window.__CODEX_CI_RELEASE_ONBOARDING__ = () => {
              clearTimeout(deadline);
              resolve();
            };
          });
        }
        ${marker}`),
    });
  });
  // Intercept the first request of the new tab at context scope; no external
  // network access is needed and the real rendered link still drives navigation.
  if (coldStart === 1) await context.route(externalLink, (route) => route.fulfill({
    contentType: "text/html",
    body: "<h1>CI external link destination</h1>",
  }));
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__CODEX_CI_NAVIGATIONS__ = [];
    window.__CODEX_CI_SIDEBAR_EVENTS__ = null;
    window.__CODEX_CI_DESCRIBE_TARGET__ = (element) => element instanceof Element ? {
      tag: element.tagName,
      role: element.getAttribute("role"),
      href: element.getAttribute("href"),
      threadId: element.getAttribute("data-app-action-sidebar-thread-id") ?? element.getAttribute("data-thread-id"),
      disabled: element.getAttribute("aria-disabled") ?? (element.matches(":disabled") ? "true" : null),
      text: (element.textContent ?? "").trim().slice(0, 120),
    } : null;
    // A detached press target can suppress click even when Playwright finishes
    // the action. Record both endpoints before the application handles them.
    let pressed;
    for (const type of ["pointerdown", "pointerup", "pointercancel", "click"]) {
      document.addEventListener(type, (event) => {
        const events = window.__CODEX_CI_SIDEBAR_EVENTS__;
        if (!events || events.length >= 16) return;
        if (type === "pointerdown") pressed = event.target;
        events.push({
          type,
          trusted: event.isTrusted,
          sameTarget: pressed === event.target,
          pressTargetConnected: pressed?.isConnected,
          target: window.__CODEX_CI_DESCRIBE_TARGET__(event.target),
          row: event.target.closest("[data-app-action-sidebar-thread-id]")?.dataset.appActionSidebarThreadId,
        });
      }, true);
    }
    window.addEventListener("message", ({ data }) => {
      if (data?.type === "navigate-to-route") window.__CODEX_CI_NAVIGATIONS__.push(data.path);
    });
  });
  page.setDefaultTimeout(45_000);
  // Promotions can arrive after the chat becomes visible, so also handle them
  // immediately before Playwright attempts an otherwise blocked action.
  await page.addLocatorHandler(
    page.getByRole("button", { name: "Continue with current model", exact: true }),
    (button) => button.click(),
  );
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.name));
  let startsBeforeNewClick = null;
  let startsAfterNewClick = null;
  let persistedAfterCount = null;
  let stage = "open initial deep link";
  let sidebarReopen = null;
  let sidebarResult = null;
  page.on("framenavigated", (frame) => {
    if (sidebarReopen && !sidebarResult && frame === page.mainFrame()) {
      sidebarReopen.frameUrls.push(frame.url());
    }
  });
  const captureSidebarReopen = async () => {
    if (!sidebarReopen) return null;
    const { rpcStart, clickedAt, ...details } = sidebarReopen;
    const browser = await page.evaluate(() => ({
      events: window.__CODEX_CI_SIDEBAR_EVENTS__,
      navigations: window.__CODEX_CI_NAVIGATIONS__,
      url: location.href,
    })).catch(() => null);
    return {
      ...details,
      browser,
      rpc: summarizeSidebarRpc(gateway.traffic.slice(rpcStart), threadId, clickedAt),
    };
  };
  try {
    const savedResponse = page.getByText("CI assistant response 1", { exact: true }).first();
    const threadRow = page.locator(`[data-app-action-sidebar-thread-id="local:${threadId}"]`);
    // Overflow measurement can change the marquee's React key and replace the
    // pressed title before pointerup. Both the center and left inset hit that
    // subtree, so click the row itself in its top padding.
    const clickThreadRow = () => threadRow.click({ position: { x: 24, y: 2 } });
    const mainVisible = async () => (await savedResponse.isVisible()) || (await threadRow.isVisible());
    await page.goto(`${base}thread/${threadId}`);
    await until(async () =>
      (await page.getByText("CI assistant response 1", { exact: true }).first().isVisible()) ||
      (await page.getByText("What type of work do you do?", { exact: true }).isVisible()),
    "saved chat or first-run screen", 60_000);
    if (coldStart === 1) {
      stage = "control: navigation before onboarding completion";
      await page.getByRole("button", { name: "Skip", exact: true }).click();
      await until(() => page.evaluate(() => typeof window.__CODEX_CI_RELEASE_ONBOARDING__ === "function"),
        "real onboarding completion is paused", 10_000);
      // Replay the old one-shot navigation in the empty transition window.
      // The real startup router must still enforce onboarding at this point.
      await page.evaluate((id) => window.dispatchEvent(new MessageEvent("message", {
        source: window,
        origin: window.location.origin,
        data: { type: "navigate-to-route", path: `/local/${id}` },
      })), threadId);
      await page.evaluate(() => window.__CODEX_CI_RELEASE_ONBOARDING__());
      await finishOnboarding(page, mainVisible);
      assert.equal(page.url(), base, "onboarding redirected the premature saved-chat route to home");
      assert.equal(await page.evaluate(() => Boolean(window.__CODEX_CI_PAUSE_EXPIRED__)), false,
        "the control released the real completion before its safety deadline");
      assert.equal(await savedResponse.isVisible(), false,
        "the old navigation does not open the saved chat across onboarding");
      assert.equal(rpcCount(gateway, "thread/read") + rpcCount(gateway, "thread/resume"), 0,
        "the premature navigation reproduces the missing thread-load RPCs");
      console.log("Verified onboarding timing control: premature navigation loses the saved chat without a thread-load RPC");
    }
    stage = "wait for onboarding and select the saved thread";
    await finishOnboarding(page, mainVisible);
    // A fresh profile can discard its initial deep link during onboarding.
    // Select the real sidebar entry only after the main surface is ready.
    if (!(await savedResponse.isVisible())) {
      await dismissDialogs(page);
      await clickThreadRow();
    }
    await savedResponse.waitFor();

    // Navigate away, then select the saved chat through a real sidebar element.
    stage = "select saved thread in sidebar";
    await page.goto(base);
    await dismissDialogs(page);
    await threadRow.waitFor();
    await dismissDialogs(page);
    const selected = await threadRow.evaluate((element) => {
      window.__CODEX_CI_SIDEBAR_EVENTS__ = [];
      return window.__CODEX_CI_DESCRIBE_TARGET__(element);
    }, null, { timeout: 2000 }).catch(() => null);
    sidebarReopen = {
      selector: "thread-row",
      selected,
      urlBefore: page.url(),
      rpcStart: gateway.traffic.length,
      clickedAt: Date.now(),
      frameUrls: [],
    };
    await clickThreadRow();
    sidebarReopen.urlAfterClick = page.url();
    await savedResponse.waitFor();
    sidebarResult = await captureSidebarReopen();
    console.log("Saved chat reopen:", JSON.stringify(sidebarResult));
    await dismissDialogs(page);
    if (coldStart === 1) {
      stage = "open external link in saved chat";
      const chatUrl = page.url();
      const openPages = context.pages().length;
      const [linkPage] = await Promise.all([
        context.waitForEvent("page", { timeout: 15000 }),
        page.getByRole("link", { name: externalLinkLabel, exact: true }).click(),
      ]);
      await linkPage.getByRole("heading", { name: "CI external link destination" }).waitFor({ timeout: 15000 });
      assert.equal(linkPage.url(), externalLink);
      assert.equal(context.pages().length, openPages + 1, "exactly one new tab opens");
      assert.equal(await linkPage.evaluate(() => window.opener === null), true, "external tab has no opener");
      assert.equal(page.url(), chatUrl, "opening a link does not navigate away from the chat");
      await linkPage.close();
      await page.bringToFront();
      await savedResponse.waitFor();

      // A service-only test cannot tell when Desktop moves the menu action
      // to another native API. Exercise the shipped entry point and cancel
      // so the normal chat assertions also cover the draft after dismissal.
      stage = "open attachment picker in saved chat";
      await page.getByRole("button", { name: "Add files and more", exact: true }).click();
      const action = page.getByText(/^(Files and folders|Add photos)$/).filter({ visible: true }).first();
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 15000 }),
        action.click(),
      ]);
      await picker.element().dispatchEvent("cancel");
      assert.equal(await picker.element().evaluate((input) => input.isConnected), false);
    }
    stage = "continue saved thread";
    const composer = page.locator('[contenteditable="true"]:visible').first();
    await composer.fill("Continue the saved CI conversation.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText("CI assistant response 2", { exact: true }).first().waitFor();

    stage = "create one new thread";
    startsBeforeNewClick = rpcCount(gateway, "thread/start");
    const newChat = page.getByRole("button", { name: /new (chat|thread|conversation)/i }).first();
    await newChat.click();
    startsAfterNewClick = rpcCount(gateway, "thread/start");
    await composer.fill("Start one new CI conversation.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.locator("#codex-web-status").getByText("Creating chat …", { exact: true }).waitFor();
    await page.getByText("CI assistant response 3", { exact: true }).first().waitFor();
    let finalThreads;
    await until(async () => {
      finalThreads = listedThreadIds(await seed.call("thread/list", {}));
      persistedAfterCount = finalThreads.size;
      return [...finalThreads].some((id) => !initialThreads.has(id));
    }, "new persistent thread", 15_000);
    assert.equal([...finalThreads].filter((id) => !initialThreads.has(id)).length, 1,
      "one new persistent thread appears in the CLI's thread list");
    const newThreadId = [...finalThreads].find((id) => !initialThreads.has(id));
    const localRequests = gateway.traffic
      .filter(({ direction }) => direction === "request")
      .map(({ message }) => message);
    assert.ok(localRequests.some(({ method, params }) =>
      ["thread/read", "thread/resume"].includes(method) && params?.threadId === threadId),
    "the saved local thread is loaded through its local app-server");
    assert.ok(localRequests.some(({ method, params }) =>
      method === "turn/start" && params?.threadId === threadId),
    "the saved local thread sends its turn to the same app-server");
    assert.ok(localRequests.some(({ method, params }) =>
      method === "turn/start" && params?.threadId === newThreadId),
    "the new local thread sends its turn to the same app-server");
    assert.equal(server.model.requests.length, 3);
    assert.equal(containerState(name).Pid, initialPid, "the same Web backend process survives both chats");
    assert.deepEqual(pageErrors, []);
    stage = "project folder picker";
    await verifyProjectFolderPicker(t, page, base, server.workspace, dismissDialogs);
    assert.equal(containerState(name).Pid, initialPid, "the Web backend also survives the project folder picker");
    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({
      persistentThreadsAdded: [...finalThreads].filter((id) => !initialThreads.has(id)).length,
      threadStartEphemeral: gateway.traffic
        .filter(({ direction, message }) => direction === "request" && message.method === "thread/start")
        .map(({ message }) => message.params?.ephemeral ?? null),
      backendPidUnchanged: true,
    }));
  } catch (error) {
    // Capture failures before the picker as well. A healthy backend with no
    // thread/read request needs the actual renderer state to diagnose startup.
    const directory = path.resolve("scratch/integration-results");
    await fs.mkdir(directory, { recursive: true });
    const visibleText = await page.locator("body").innerText().catch(() => "unavailable");
    const navigations = await page.evaluate(() => window.__CODEX_CI_NAVIGATIONS__ ?? []).catch(() => []);
    const sidebarDiagnostic = sidebarResult ?? await captureSidebarReopen();
    const artifact = path.join(directory, `runtime-cold-start-${coldStart}`);
    const captures = await Promise.allSettled([
      page.screenshot({ path: `${artifact}.png`, fullPage: true }),
      page.content().then((html) => fs.writeFile(`${artifact}.html`, html)),
      fs.writeFile(`${artifact}.json`, JSON.stringify({ stage, url: page.url(), visibleText, navigations, sidebarReopen: sidebarDiagnostic }, null, 2)),
    ]);
    for (const capture of captures) {
      if (capture.status === "rejected") console.log(`Could not capture browser diagnostic: ${capture.reason}`);
    }
    console.log(JSON.stringify({ stage, url: page.url(), visibleText: visibleText.slice(0, 4000), navigations, sidebarReopen: sidebarDiagnostic }));
    const methods = gateway.traffic
      .filter(({ direction }) => direction === "request")
      .map(({ message }) => message.method);
    const starts = gateway.traffic
      .filter(({ direction, message }) => direction === "request" && message.method === "thread/start")
      .map(({ at, message }) => ({
        at,
        keys: Object.keys(message.params ?? {}).sort(),
        ephemeral: message.params?.ephemeral,
        historyMode: message.params?.historyMode,
        threadSourceType: typeof message.params?.threadSource,
        parametersHash: createHash("sha256").update(JSON.stringify(message.params ?? {})).digest("hex").slice(0, 12),
      }));
    const dialogs = await page.getByRole("dialog").allTextContents().catch(() => []);
    throw new Error(
      `${error.message}\nVisible dialogs: ${JSON.stringify(dialogs.map((text) => text.slice(0, 1500)))}\nWeb state: ${JSON.stringify(containerState(name))}\nRPC methods: ${JSON.stringify(methods)}\nThread starts: ${JSON.stringify(starts)}\nStarts before/after New click: ${startsBeforeNewClick}/${startsAfterNewClick}\nPersisted thread counts before/after: ${initialThreads.size}/${persistedAfterCount}\nRPC trace: ${JSON.stringify(safeRpcTrace(name))}\nWeb diagnostics: ${JSON.stringify(safeWebDiagnostics(name))}\nBrowser error types: ${JSON.stringify(pageErrors)}`,
      { cause: error },
    );
  }
}
