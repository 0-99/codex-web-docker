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
import { installWebAuth } from "./web-auth";
import { verifyLegacyWorkspaceRoute } from "./workspace-routing";
import { normalizeLanguages, withBrowserLanguages } from "./electron/locale";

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
      data: unknown;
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
      data: unknown;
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

type BridgedMessagePort = {
  close: () => void;
  on: (event: string, listener: MessagePortListener) => unknown;
  postMessage: (message: unknown) => void;
  start: () => void;
};

class WebSocketMessagePort implements BridgedMessagePort {
  private closed = false;
  private readonly pendingMessages: unknown[] = [];
  private readonly listeners = new Map<string, Set<MessagePortListener>>();

  constructor(
    private readonly portId: string,
    private readonly sendToRenderer: (message: MainToRendererMessage) => void,
    private readonly onClosed: () => void,
  ) {}

  on(event: string, listener: MessagePortListener): this {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    if (event === "message") {
      for (const data of this.pendingMessages.splice(0)) {
        this.receiveMessage(data);
      }
    }

    return this;
  }

  postMessage(data: unknown): void {
    if (this.closed) {
      return;
    }
    this.sendToRenderer({
      type: "message-port-message",
      portId: this.portId,
      data,
    });
  }

  start(): void {}

  close(): void {
    if (!this.markClosed()) {
      return;
    }
    this.sendToRenderer({
      type: "message-port-close",
      portId: this.portId,
    });
  }

  receiveMessage(data: unknown): void {
    if (this.closed) {
      return;
    }
    const listeners = this.listeners.get("message");
    if (!listeners || listeners.size === 0) {
      this.pendingMessages.push(data);
      return;
    }
    for (const listener of listeners) {
      listener({ data });
    }
  }

  disconnect(): void {
    if (!this.markClosed()) {
      return;
    }
    this.emit("close");
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }

  private markClosed(): boolean {
    if (this.closed) {
      return false;
    }
    this.closed = true;
    this.pendingMessages.length = 0;
    this.onClosed();
    return true;
  }
}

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
};

type IpcMainBridgeState = {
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

async function getWorkspaceDirectoryEntries({
  directoryPath,
  directoriesOnly,
}: {
  directoryPath: string | null;
  directoriesOnly: boolean;
}): Promise<WorkspaceDirectoryEntries> {
  const requestedPath = directoryPath?.trim() || os.homedir();
  const resolvedPath = path.resolve(requestedPath);
  const stat = await fs.stat(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`Directory not found: ${requestedPath}`);
  }

  const entries = (await fs.readdir(resolvedPath, { withFileTypes: true }))
    .flatMap((entry): WorkspaceDirectoryEntry[] => {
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

  const versions = process.versions as NodeJS.ProcessVersions & {
    electron?: string;
  };
  if (!versions.electron) {
    Object.defineProperty(versions, "electron", {
      value: "41.2.0",
      configurable: true,
      enumerable: true,
      writable: false,
    });
  }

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

  const uploadRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "codex-web-uploads-"),
  );

  // mkdtemp is owner-only. The separate all-in-one CLI needs traversal
  // and read access to browser attachments referenced by their local path.
  const shareUploads = process.env.CODEX_ALL_IN_ONE === "1" &&
    process.env.CODEX_WEB_SHARED_UID !== "1";
  if (shareUploads) await fs.chmod(uploadRoot, 0o750);

  app.post(uploadPath, async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "expected multipart upload body" });
    }

    const files = await Array.fromAsync(
      (async function* () {
        for await (const part of request.files()) {
          const label = part.filename?.trim() || "upload";

          const uploadedPath = path.join(uploadRoot, randomUUID());

          await fs.writeFile(uploadedPath, await part.toBuffer(), {
              mode: shareUploads ? 0o640 : 0o666,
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

  websocketServer.on("connection", (socket, request) => {
    const locale = new URL(
      request.url ?? "/",
      "http://localhost",
    ).searchParams.get("locale");
    const languages = normalizeLanguages(
      locale ?? request.headers["accept-language"] ?? "",
    );
    let rendererWindow: RendererWindow | undefined;
    // Each tab is a real registered app view, with its own IPC client and ownership.
    const rendererReady = withBrowserLanguages(languages, () =>
      rendererWindowFactory.then(async (createWindow) => {
        if (socket.readyState !== WebSocket.OPEN) return undefined;
        const window = await createWindow();
        if (socket.readyState !== WebSocket.OPEN) {
          window.destroy();
          return undefined;
        }
        rendererWindow = window;
        rendererSockets.set(window.webContents.id, socket);
        return window;
      }),
    ).catch((error) => {
      console.error("[ipc-bridge] failed to create renderer window", error);
      socket.close(1011, "Renderer initialization failed");
      return undefined;
    });

    const messagePorts = new Map<string, WebSocketMessagePort>();
    const dispatchPostMessage = (
      channel: string,
      message: unknown,
      ports: WebSocketMessagePort[],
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
      for (const port of messagePorts.values()) {
        port.disconnect();
      }
      messagePorts.clear();
      if (rendererWindow) {
        rendererSockets.delete(rendererWindow.webContents.id);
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

        if (message.type === "ipc-renderer-post-message") {
          if (new Set(message.portIds).size !== message.portIds.length) {
            console.error("[ipc-bridge] duplicate transferred MessagePort id");
            return;
          }

          const ports = message.portIds.map((portId) => {
            const existingPort = messagePorts.get(portId);
            if (existingPort) {
              existingPort.disconnect();
            }
            const port = new WebSocketMessagePort(
              portId,
              (message) => {
                if (socket.readyState === WebSocket.OPEN) {
                  socket.send(JSON.stringify(message));
                }
              },
              () => messagePorts.delete(portId),
            );
            messagePorts.set(portId, port);
            return port;
          });

          dispatchPostMessage(
            message.channel,
            message.message,
            ports,
            window.id,
          );
          return;
        }

        if (message.type === "message-port-message") {
          messagePorts.get(message.portId)?.receiveMessage(message.data);
          return;
        }

        if (message.type === "message-port-close") {
          messagePorts.get(message.portId)?.disconnect();
          return;
        }

        if (message.type === "workspace-directory-entries-request") {
          const { requestId } = message;
          getWorkspaceDirectoryEntries(message)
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
