#!/usr/bin/env node

declare global {
  var __CODEX_SHIM_VALUES__: {
    version: string;
  };
}

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs as parseCliArgs } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { installModuleAliasHook } from "./module";
import {
  basePathWithoutTrailingSlash,
  normalizeBasePath,
  pathAtBase,
} from "./base-path";
import { installWebRuntime } from "./web-runtime";
import { installFilePreviews } from "./file-preview";
import { installUploadRetention } from "./upload-retention";
import { installWebAuth } from "./web-auth";
import { verifyLegacyWorkspaceRoute } from "./workspace-routing";
import { normalizeLanguages, withBrowserLanguages } from "./electron/locale";
import { installElectronProcessVersions } from "./electron/process-versions";
import { serialize, deserialize } from "@ungap/structured-clone";
import {
  MessagePortBridge,
  type MessagePortMain,
} from "./electron/message-port";

export type ServerOptions = {
  basePath: string;
  host: string;
  port: number;
};

type StartServerOptions = {
  startMainApp?: boolean;
};

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
      sourceUrl: string;
    }
  | {
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
      sourceUrl: string;
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
      sourceUrl?: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    }
  | {
      type: "workspace-directory-entries-request";
      requestId: string;
      directoryPath: string | null;
      directoriesOnly: boolean;
    };

type MainToRendererMessage =
  | {
      type: "ipc-main-post-message";
      channel: string;
      message: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "ipc-main-event";
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: true;
      result: WorkspaceDirectoryEntries;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    };

type WorkspaceDirectoryEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
};

type WorkspaceDirectoryEntries = {
  directoryPath: string;
  parentPath: string | null;
  entries: WorkspaceDirectoryEntry[];
};

type MessagePortListener = (...args: unknown[]) => void;

type BridgedMessagePort = MessagePortMain;

function workspaceDirectoryEntryTypeRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.type === "directory" ? 0 : 1;
}

function workspaceDirectoryEntryHiddenRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.name.startsWith(".") ? 1 : 0;
}

function compareWorkspaceDirectoryEntries(
  left: WorkspaceDirectoryEntry,
  right: WorkspaceDirectoryEntry,
): number {
  return (
    workspaceDirectoryEntryTypeRank(left) -
      workspaceDirectoryEntryTypeRank(right) ||
    workspaceDirectoryEntryHiddenRank(left) -
      workspaceDirectoryEntryHiddenRank(right) ||
    left.name.localeCompare(right.name)
  );
}

type RendererWindow = {
  id: number;
  webContents: { id: number };
  destroy: () => void;
  isDestroyed: () => boolean;
  once: (event: string, listener: MessagePortListener) => unknown;
};

type IpcMainBridgeState = {
  postToRenderer?: (
    webContentsId: number,
    channel: string,
    message: unknown,
    ports: MessagePortMain[],
  ) => void;
  setRendererWindowFactory?: (factory: () => Promise<RendererWindow>) => void;
  sendToRenderer?: (
    webContentsId: number,
    message: MainToRendererMessage,
  ) => void;
  handleRendererInvoke?: (
    channel: string,
    args: unknown[],
    windowId: number,
  ) => Promise<unknown>;
  handleRendererPostMessage?: (
    channel: string,
    message: unknown,
    ports: BridgedMessagePort[],
    windowId: number,
  ) => void;
  handleRendererSend?: (
    channel: string,
    args: unknown[],
    windowId: number,
  ) => void;
};

function printUsage(): void {
  console.log(
    [
      "Usage:",
      "  server [--base-path <path>] [--host <host>] [--port <port>]",
      "",
      "Defaults:",
      "  --base-path $CODEX_WEB_BASE_PATH or /",
      "  --host 127.0.0.1",
      "  --port 8214",
      "",
      "Examples:",
      "  yarn server",
      "  yarn server --base-path /my/example/subdir/ --port 9000",
    ].join("\n"),
  );
}

function parsePort(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return parsed;
}

function parseServerArgs(args: string[]): ServerOptions {
  const parsed = parseCliArgs({
    args,
    allowPositionals: false,
    options: {
      "base-path": {
        type: "string",
      },
      help: {
        short: "h",
        type: "boolean",
      },
      host: {
        type: "string",
      },
      port: {
        type: "string",
      },
    },
    strict: true,
  });

  if (parsed.values.help) {
    printUsage();
    process.exit(0);
  }

  return {
    basePath: normalizeBasePath(
      parsed.values["base-path"] ?? process.env.CODEX_WEB_BASE_PATH,
    ),
    host: parsed.values.host ?? "127.0.0.1",
    port: parsed.values.port ? parsePort(parsed.values.port) : 8214,
  };
}

function getIpcMainBridgeState(): IpcMainBridgeState {
  const globals = globalThis as typeof globalThis & {
    __codexElectronIpcBridge?: IpcMainBridgeState;
  };
  if (!globals.__codexElectronIpcBridge) {
    globals.__codexElectronIpcBridge = {};
  }
  return globals.__codexElectronIpcBridge;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

export async function getWorkspaceDirectoryEntries({
  directoryPath,
  directoriesOnly,
}: {
  directoryPath: string | null;
  directoriesOnly: boolean;
}, storageRoot: string): Promise<WorkspaceDirectoryEntries> {
  const requestedPath = directoryPath?.trim() || os.homedir();
  const resolvedPath = path.resolve(requestedPath);
  const stat = await fs.stat(resolvedPath, { bigint: true });
  if (!stat.isDirectory()) {
    throw new Error(`Directory not found: ${requestedPath}`);
  }

  // The workspace can be mounted at two paths. Compare directory identity
  // so the picker hides only our active store, including through either mount.
  const children = await fs.readdir(resolvedPath, { withFileTypes: true });
  const storageName = path.basename(storageRoot);
  const parent = directoriesOnly && children.some((entry) => entry.name === storageName)
    ? await fs.stat(path.dirname(storageRoot), { bigint: true }).catch(() => undefined)
    : undefined;
  const hideStorage = parent?.dev === stat.dev && parent.ino === stat.ino;
  const entries = children
    .flatMap((entry): WorkspaceDirectoryEntry[] => {
      if (hideStorage && entry.name === storageName) return [];
      const type = entry.isDirectory() ? "directory" : "file";
      if (directoriesOnly && type !== "directory") {
        return [];
      }

      return [
        {
          name: entry.name,
          path: path.join(resolvedPath, entry.name),
          type,
        },
      ];
    })
    .sort(compareWorkspaceDirectoryEntries);

  const rootPath = path.parse(resolvedPath).root;
  const parentPath =
    resolvedPath === rootPath ? null : path.dirname(resolvedPath);

  return {
    directoryPath: resolvedPath,
    parentPath,
    entries,
  };
}

function ensureElectronLikeProcessContext(): void {
  process.env.BUILD_FLAVOR = "prod";
  installElectronProcessVersions();

  const processWithElectronFields = process as NodeJS.Process & {
    getSystemVersion?: () => string;
    resourcesPath?: string;
    type?: string;
  };
  const systemVersion =
    process.platform === "darwin"
      ? execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
          encoding: "utf8",
        }).trim()
      : os.release();
  processWithElectronFields.getSystemVersion ??= () => systemVersion;
  processWithElectronFields.resourcesPath ??= path.resolve(
    __dirname,
    "../../scratch/asar",
  );
  processWithElectronFields.type ??= "browser";
}

async function createUploadStorage(shareUploads: boolean) {
  // Never create a missing mount point: a private directory at the same
  // path would look correctly configured but remain invisible to the CLI.
  const configured = process.env.CODEX_WEB_UPLOAD_DIR?.trim();
  const external = process.env.CODEX_ALL_IN_ONE !== "1" &&
    Boolean(process.env.CODEX_APP_SERVER_URL?.trim());
  if (configured || external) {
    let reason = configured ? "must be an absolute path" : "is unset";
    if (configured && path.isAbsolute(configured)) {
      try {
        // Create each level separately so neither a missing mount nor a
        // symlink in the workspace can silently redirect the upload store.
        const storageRoot = path.join(configured, ".codex-web-internal");
        const uploadRoot = path.join(storageRoot, ".uploads");
        for (const directory of [storageRoot, uploadRoot]) {
          try {
            await fs.mkdir(directory, { mode: shareUploads ? 0o750 : 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            if (!(await fs.lstat(directory)).isDirectory()) throw error;
          }
        }
        await fs.access(uploadRoot, fs.constants.W_OK | fs.constants.X_OK);
        // Ignore the whole application directory in Git, but only pass
        // the attachment subdirectory to the upload and expiry handlers.
        try {
          await fs.writeFile(path.join(storageRoot, ".gitignore"), "*\n", { flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        return { storageRoot, uploadRoot };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
        reason = `is unavailable (${code})`;
      }
    }
    console.warn(
      `[uploads] CODEX_WEB_UPLOAD_DIR ${reason}. Using the system temp directory. ` +
      (external
        ? "A separate CLI may not see file attachments. Set CODEX_WEB_UPLOAD_DIR on Web to a persistent directory mounted at the same path in both containers."
        : "Check the configured directory and its permissions."),
    );
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-web-uploads-"));
  // The separate all-in-one CLI user needs group traversal for local paths.
  if (shareUploads) await fs.chmod(root, 0o750);
  return { storageRoot: root, uploadRoot: root };
}

export async function startIpcBridgeServer(
  options: ServerOptions,
  { startMainApp = true }: StartServerOptions = {},
) {
  const bridgeState = getIpcMainBridgeState();
  const app = Fastify({ logger: false });
  const websocketServer = new WebSocketServer({ noServer: true });
  const { basePath } = options;
  const allowWebSocket = await installWebAuth(app, basePath);
  const basePathWithoutSlash = basePathWithoutTrailingSlash(basePath);
  const uploadPath = pathAtBase(basePath, "__backend/upload");
  const ipcPath = pathAtBase(basePath, "__backend/ipc");
  const fileSystemPrefix = pathAtBase(basePath, "@fs/");
  const webviewRoot = path.resolve(__dirname, "../../scratch/asar/webview");
  const indexHtmlTemplate = await fs.readFile(
    path.join(webviewRoot, "index.html"),
    "utf8",
  );
  const escapedBasePath = basePath
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  let indexHtml = indexHtmlTemplate
    .replace('<base href="/" />', `<base href="${escapedBasePath}" />`)
    .replace(
      '<link rel="manifest" href="/manifest.json" />',
      `<link rel="manifest" href="${escapedBasePath}manifest.json" crossorigin="use-credentials" />`,
    );

  indexHtml = await installWebRuntime(app, basePath, indexHtml);

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: Infinity,
    },
  });

  const shareUploads = process.env.CODEX_ALL_IN_ONE === "1" &&
    process.env.CODEX_WEB_SHARED_UID !== "1";
  const { storageRoot, uploadRoot } = await createUploadStorage(shareUploads);
  await installUploadRetention(app, uploadRoot);

  app.post(uploadPath, async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "expected multipart upload body" });
    }

    const files = await Array.fromAsync(
      (async function* () {
        for await (const part of request.files()) {
          const label = part.filename?.trim() || "upload";

          // Desktop tests fsPath before the display label when deciding
          // whether to send image bytes. Keep only its supported raster
          // suffixes and never use the client-supplied basename on disk.
          const extension = path.extname(label).toLowerCase();
          const suffix = [".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(extension)
            ? extension
            : "";
          const uploadedPath = path.join(uploadRoot, randomUUID() + suffix);

          await fs.writeFile(uploadedPath, await part.toBuffer(), {
            flag: "wx",
            mode: shareUploads ? 0o640 : 0o600,
          });

          yield {
            label,
            path: uploadedPath,
            fsPath: uploadedPath,
          };
        }
      })(),
    );

    return reply.send({ files });
  });

  installFilePreviews(app, fileSystemPrefix);

  await app.register(fastifyStatic, {
    root: webviewRoot,
    prefix: basePath,
    index: false,
  });

  if (basePath !== "/") {
    app.get(basePathWithoutSlash, async (request, reply) => {
      const queryIndex = request.url.indexOf("?");
      const query = queryIndex === -1 ? "" : request.url.slice(queryIndex);
      return reply.redirect(`${basePath}${query}`);
    });
  }

  app.get(basePath, async (_request, reply) => {
    return reply.type("text/html; charset=utf-8").send(indexHtml);
  });

  app.setNotFoundHandler((request, reply) => {
    const host = request.headers.host ?? "localhost";
    const requestPath = new URL(request.url, `http://${host}`).pathname;

    if (requestPath.startsWith(fileSystemPrefix)) {
      return reply.code(404).send({ error: "Not Found" });
    }

    if (request.method === "GET" && requestPath.startsWith(basePath)) {
      return reply.type("text/html; charset=utf-8").send(indexHtml);
    }
    return reply.code(404).send({ error: "Not Found" });
  });

  app.server.on("upgrade", (request, socket, head) => {
    const requestUrl = request.url ?? "/";
    const host = request.headers.host ?? "localhost";
    const url = new URL(requestUrl, `http://${host}`);
    if (url.pathname !== ipcPath) {
      socket.destroy();
      return;
    }
    if (!allowWebSocket(request, socket)) {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }

    websocketServer.handleUpgrade(request, socket, head, (upgradedSocket) => {
      websocketServer.emit("connection", upgradedSocket, request);
    });
  });

  const rendererSockets = new Map<number, WebSocket>();
  const rendererPorts = new Map<number, MessagePortBridge>();
  const rendererWindowFactory = new Promise<() => Promise<RendererWindow>>(
    (resolve) => {
      bridgeState.setRendererWindowFactory = resolve;
    },
  );
  bridgeState.sendToRenderer = (webContentsId, message): void => {
    const socket = rendererSockets.get(webContentsId);
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  };

  bridgeState.postToRenderer = (
    webContentsId,
    channel,
    message,
    ports,
  ): void => {
    const bridge = rendererPorts.get(webContentsId);
    if (!bridge) {
      for (const port of ports) port.close();
      return;
    }
    bridgeState.sendToRenderer?.(webContentsId, {
      type: "ipc-main-post-message",
      channel,
      message: serialize(message),
      portIds: bridge.exportPorts(ports),
    });
  };

  websocketServer.on("connection", (socket, request) => {
    const locale = new URL(
      request.url ?? "/",
      "http://localhost",
    ).searchParams.get("locale");
    const languages = normalizeLanguages(
      locale ?? request.headers["accept-language"] ?? "",
    );
    const portBridge = new MessagePortBridge((packet) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify(
            packet.type === "message-port-message"
              ? { ...packet, data: serialize(packet.data) }
              : packet,
          ),
        );
      }
    });
    let rendererWindow: RendererWindow | undefined;
    // Each tab is a real registered app view, with its own IPC client and ownership.
    const rendererReady = withBrowserLanguages(languages, () =>
      rendererWindowFactory.then(async (createWindow) => {
        if (socket.readyState !== WebSocket.OPEN) return undefined;
        const window = await createWindow();
        if (socket.readyState !== WebSocket.OPEN || window.isDestroyed()) {
          window.destroy();
          socket.close(1012, "Renderer window closed");
          return undefined;
        }
        rendererWindow = window;
        // Workspace changes can close an app view while its browser is connected.
        // Let the browser reconnect instead of dispatching IPC to a dead window.
        window.once("closed", () =>
          socket.close(1012, "Renderer window closed"),
        );
        rendererSockets.set(window.webContents.id, socket);
        rendererPorts.set(window.webContents.id, portBridge);
        return window;
      }),
    ).catch((error) => {
      console.error("[ipc-bridge] failed to create renderer window", error);
      socket.close(1011, "Renderer initialization failed");
      return undefined;
    });

    const dispatchPostMessage = (
      channel: string,
      message: unknown,
      ports: MessagePortMain[],
      windowId: number,
    ): void => {
      const handler = bridgeState.handleRendererPostMessage;
      if (handler) {
        handler(channel, message, ports, windowId);
        return;
      }

      console.error(
        `[ipc-bridge] no ipcMain postMessage handler for channel ${channel}`,
      );
      for (const port of ports) {
        port.close();
      }
    };

    socket.on("close", () => {
      portBridge.close();
      if (rendererWindow) {
        rendererSockets.delete(rendererWindow.webContents.id);
        rendererPorts.delete(rendererWindow.webContents.id);
        rendererWindow.destroy();
      }
    });

    socket.on("message", (rawData) =>
      withBrowserLanguages(languages, async () => {
        const window = await rendererReady;
        if (!window || socket.readyState !== WebSocket.OPEN) return;
        let message: RendererToMainMessage;
        try {
          message = JSON.parse(String(rawData)) as RendererToMainMessage;
        } catch (error) {
          console.error("[ipc-bridge] invalid JSON payload", error);
          return;
        }

        if (message.type === "ipc-renderer-send") {
          bridgeState.handleRendererSend?.(
            message.channel,
            message.args,
            window.id,
          );
          return;
        }

        if (
          message.type === "ipc-renderer-post-message" ||
          message.type === "message-port-message" ||
          message.type === "message-port-close"
        ) {
          try {
            if (message.type === "ipc-renderer-post-message") {
              const ports = portBridge.importPorts(message.portIds);
              dispatchPostMessage(
                message.channel,
                message.message,
                ports,
                window.id,
              );
            } else if (message.type === "message-port-message") {
              portBridge.receive({ ...message, data: deserialize(message.data) });
            } else {
              portBridge.receive(message);
            }
          } catch (error) {
            console.error("[ipc-bridge] invalid MessagePort payload", error);
            socket.close(1003, "Invalid MessagePort payload");
          }
          return;
        }

        if (message.type === "workspace-directory-entries-request") {
          const { requestId } = message;
          getWorkspaceDirectoryEntries(message, storageRoot)
            .then((result) => {
              const payload: MainToRendererMessage = {
                type: "workspace-directory-entries-result",
                requestId,
                ok: true,
                result,
              };
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(payload));
              }
            })
            .catch((error) => {
              const payload: MainToRendererMessage = {
                type: "workspace-directory-entries-result",
                requestId,
                ok: false,
                errorMessage: errorMessage(error),
              };
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(payload));
              }
            });
          return;
        }

        if (message.type === "ipc-renderer-invoke") {
          const { channel, requestId, args } = message;
          // Enter the promise chain before invoking Desktop so synchronous
          // handler throws reach the same IPC error reply as rejections.
          Promise.resolve()
            .then(() => {
              if (!bridgeState.handleRendererInvoke) {
                throw new Error(
                  `[ipc-bridge] no ipcMain.handle for channel ${channel}`,
                );
              }
              return bridgeState.handleRendererInvoke(channel, args, window.id);
            })
            .then((result) => {
              const payload: MainToRendererMessage = {
                type: "ipc-renderer-invoke-result",
                requestId,
                ok: true,
                result,
              };
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(payload));
              }
            })
            .catch((error) => {
              const payload: MainToRendererMessage = {
                type: "ipc-renderer-invoke-result",
                requestId,
                ok: false,
                errorMessage: errorMessage(error),
              };
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(payload));
              }
            });
        }
      }),
    );
  });

  await app.listen({ host: options.host, port: options.port });
  console.log(
    `IPC bridge listening at ws://${options.host}:${options.port}${ipcPath}`,
  );

  if (!startMainApp) {
    return app;
  }

  ensureElectronLikeProcessContext();
  installModuleAliasHook();
  // The pinned Desktop patch passes its existing URL builder and policy-bound
  // transport into this fork-owned verifier. No default endpoint is added here.
  globalThis.__codexWebVerifyLegacyWorkspaceRoute = verifyLegacyWorkspaceRoute;

  const packageJson = JSON.parse(
    await fs.readFile(
      path.resolve(__dirname, "../../scratch/asar/package.json"),
      "utf8",
    ),
  );

  globalThis.__CODEX_SHIM_VALUES__ = {
    version: packageJson.version,
  };

  // The upstream entrypoint initializes network policy and starts the app once.
  require(path.resolve(__dirname, "../../scratch/asar", packageJson.main));

  return app;
}

async function main(args: string[]) {
  // Linux treats PID 1 specially: install a handler so the Docker entrypoint
  // honors the proxy's terminate-parent action as well as docker stop.
  process.once("SIGTERM", () => process.exit(143));
  const options = parseServerArgs(args);

  await startIpcBridgeServer(options);
}

if (require.main === module) {
  void main(process.argv.slice(2));
}
