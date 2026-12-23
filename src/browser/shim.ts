import { serialize, deserialize } from "@ungap/structured-clone";
import electronVersions from "../electron-versions.json";
import {
  dispatchNavigateToRoute,
  getDocumentBasePath,
  mapBrowserPathToInitialRoute,
  mapBrowserPathToRoute,
  mapMemoryPathToBrowserPath,
} from "./routes";
import {
  handleLocalFilePickerMessage,
  isLocalFilePickerMessage,
  pickBrowserFiles,
} from "./files";
import {
  openSelectWorkspaceRootDialog,
  type WorkspaceDirectoryEntries,
} from "./workspace-root-dialog";
import {
  browserWindowFocus,
  installBrowserWindowFocus,
  withBrowserWindowFocus,
} from "./window-focus";

type IpcListener = (event: unknown, ...args: unknown[]) => void;

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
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
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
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

const RECONNECT_DELAY_MS = 1_000;

type MemoryNavigationChange = {
  action: "POP" | "PUSH" | "REPLACE";
  delta: number;
  location: {
    hash: string;
    key: string;
    pathname: string;
    search: string;
    state: unknown;
  };
};

type StatsigGateEvaluation = {
  name: string;
  value: boolean;
  [key: string]: unknown;
};

type StatsigDynamicConfigEvaluation = {
  name: string;
  value: Record<string, unknown>;
  get: (key: string, fallback?: unknown) => unknown;
  [key: string]: unknown;
};

type ElectronShimState = {
  withBrowserServices: (services: Record<string, unknown>) => Record<string, unknown>;
  initialRoute?: string;
  initialSidebarState?: boolean;
  webBuildRevision?: string;
  closeSidebar?: () => void;
  onMemoryNavigationChanged?: (navigation: MemoryNavigationChange) => void;
  overrideAdapter?: {
    getGateOverride?: (
      evaluation: StatsigGateEvaluation,
      ...args: unknown[]
    ) => StatsigGateEvaluation | null;
    getDynamicConfigOverride?: (
      evaluation: StatsigDynamicConfigEvaluation,
      ...args: unknown[]
    ) => StatsigDynamicConfigEvaluation | null;
  };
};

declare global {
  interface Window {
    __ELECTRON_SHIM__?: ElectronShimState;
  }
}

declare const __CODEX_APP_VERSION__: string;
declare const __CODEX_WEB_REVISION__: string;

let requestCounter = 0;
let socket: WebSocket | null = null;
let needsReload = false;
let reconnectTimeoutId: number | null = null;
const outboundQueue: RendererToMainMessage[] = [];
const pendingInvokes = new Map<
  string,
  {
    reject: (reason?: unknown) => void;
    resolve: (value: unknown) => void;
  }
>();
const pendingDirectoryEntries = new Map<
  string,
  {
    reject: (reason?: unknown) => void;
    resolve: (value: WorkspaceDirectoryEntries) => void;
  }
>();
const rendererListeners = new Map<string, Set<IpcListener>>();
const messagePorts = new Map<string, MessagePort>();

function unimplemented(method: string): never {
  debugger;
  throw new Error(`[electron-stub] ${method} is not implemented`);
}

export function emitRendererEvent(
  channel: string,
  args: unknown[],
  ports: MessagePort[] = [],
): void {
  const listeners = rendererListeners.get(channel);
  if (!listeners || listeners.size === 0) {
    return;
  }
  const event = { sender: null, ports };
  for (const listener of listeners) {
    listener(event, ...args);
  }
}

function bindMessagePort(portId: string, port: MessagePort): void {
  if (messagePorts.has(portId))
    throw new Error("Duplicate transferred MessagePort id");
  messagePorts.set(portId, port);
  port.addEventListener("message", (event) => {
    enqueueMessage({
      type: "message-port-message",
      portId,
      data: serialize(event.data),
      portIds: exportMessagePorts(event.ports),
    });
  });
  const close = () => {
    if (messagePorts.delete(portId)) {
      port.close();
      enqueueMessage({ type: "message-port-close", portId });
    }
  };
  port.addEventListener("messageerror", close);
  port.addEventListener("close", close);
  port.start();
}

function exportMessagePorts(ports: readonly Transferable[]): string[] {
  return ports.map((port) => {
    if (!(port instanceof MessagePort)) {
      throw new TypeError(
        "Only MessagePort transfers are supported by the browser IPC bridge.",
      );
    }
    const portId = `message_port_${nextRequestId()}`;
    bindMessagePort(portId, structuredClone(port, { transfer: [port] }));
    return portId;
  });
}

function importMessagePorts(ids: string[]): MessagePort[] {
  return ids.map((id) => {
    const channel = new MessageChannel();
    bindMessagePort(id, channel.port1);
    return channel.port2;
  });
}

function handleIncomingMessage(message: MainToRendererMessage): void {
  if (message.type === "ipc-main-post-message") {
    emitRendererEvent(
      message.channel,
      [deserialize(message.message)],
      importMessagePorts(message.portIds),
    );
    return;
  }

  if (message.type === "ipc-main-event") {
    // Only Desktop view messages carry this focus protocol. Translate at delivery
    // time using the receiving tab, rather than the backend's hidden window.
    emitRendererEvent(
      message.channel,
      message.channel === "codex_desktop:message-for-view"
        ? message.args.map((value) => withBrowserWindowFocus(value, document))
        : message.args,
    );
    return;
  }

  if (message.type === "ipc-renderer-invoke-result") {
    const pending = pendingInvokes.get(message.requestId);
    if (!pending) {
      return;
    }
    pendingInvokes.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(new Error(message.errorMessage));
    return;
  }

  if (message.type === "message-port-message") {
    messagePorts
      .get(message.portId)
      ?.postMessage(
        deserialize(message.data),
        importMessagePorts(message.portIds),
      );
    return;
  }

  if (message.type === "message-port-close") {
    const port = messagePorts.get(message.portId);
    messagePorts.delete(message.portId);
    port?.close();
    return;
  }

  if (message.type === "workspace-directory-entries-result") {
    const pending = pendingDirectoryEntries.get(message.requestId);
    if (!pending) {
      return;
    }
    pendingDirectoryEntries.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(new Error(message.errorMessage));
  }
}

function flushOutboundQueue(): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return;
  }
  for (const message of outboundQueue.splice(0)) {
    socket.send(JSON.stringify(message));
  }
}

function scheduleReconnect(): void {
  if (reconnectTimeoutId !== null) {
    return;
  }
  reconnectTimeoutId = window.setTimeout(() => {
    reconnectTimeoutId = null;
    ensureSocket();
  }, RECONNECT_DELAY_MS);
}

function ensureSocket(): void {
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  const socketUrl = new URL("__backend/ipc", document.baseURI);
  socketUrl.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  socketUrl.searchParams.set(
    "locale",
    (navigator.languages?.length ? navigator.languages : [navigator.language]).join(","),
  );
  socket = new WebSocket(socketUrl);
  socket.addEventListener("open", () => {
    // App-host RPC transfers MessagePorts once at startup. A new connection needs
    // a fresh app view; replaying requests against the closed ports cannot recover it.
    if (needsReload) {
      window.location.reload();
      return;
    }
    flushOutboundQueue();
  });
  socket.addEventListener("message", (event) => {
    try {
      const message = JSON.parse(String(event.data)) as MainToRendererMessage;
      handleIncomingMessage(message);
    } catch (error) {
      console.error(
        "[electron-stub] failed to parse IPC bridge message",
        error,
      );
    }
  });
  socket.addEventListener("close", () => {
    needsReload = true;
    const error = new Error("Connection to Codex was lost");
    for (const pending of pendingInvokes.values()) pending.reject(error);
    pendingInvokes.clear();
    for (const pending of pendingDirectoryEntries.values())
      pending.reject(error);
    pendingDirectoryEntries.clear();
    outboundQueue.length = 0;
    for (const port of messagePorts.values()) {
      port.close();
    }
    messagePorts.clear();
    scheduleReconnect();
  });
  socket.addEventListener("error", () => {
    scheduleReconnect();
  });
}

function enqueueMessage(message: RendererToMainMessage): void {
  outboundQueue.push(message);
  ensureSocket();
  flushOutboundQueue();
}

function nextRequestId(): string {
  requestCounter += 1;
  return `ipc_bridge_${requestCounter}`;
}

function invokeMain(channel: string, args: unknown[]): Promise<unknown> {
  const requestId = nextRequestId();
  return new Promise((resolve, reject) => {
    pendingInvokes.set(requestId, { resolve, reject });
    enqueueMessage({
      type: "ipc-renderer-invoke",
      requestId,
      channel,
      args,
    });
  });
}

function addIpcListener(channel: string, listener: IpcListener): void {
  const listeners = rendererListeners.get(channel) ?? new Set<IpcListener>();
  listeners.add(listener);
  rendererListeners.set(channel, listeners);
}

function shouldCloseSidebarForMemoryPath(path: string): boolean {
  return (
    path === "/" ||
    path.startsWith("/local/") ||
    path === "/skills" ||
    path === "/automations"
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUnhandledAddWorkspaceRootOptionMessage(value: unknown): value is {
  root?: unknown;
  type: "electron-add-new-workspace-root-option";
} {
  return (
    isRecord(value) &&
    value.type === "electron-add-new-workspace-root-option" &&
    typeof value.root !== "string"
  );
}

function isOpenInBrowserMessage(value: unknown): value is {
  type: "open-in-browser";
  url: string;
} {
  return (
    isRecord(value) &&
    value.type === "open-in-browser" &&
    typeof value.url === "string"
  );
}

function requestWorkspaceDirectoryEntries(
  directoryPath: string | null,
): Promise<WorkspaceDirectoryEntries> {
  const requestId = nextRequestId();
  return new Promise((resolve, reject) => {
    pendingDirectoryEntries.set(requestId, { resolve, reject });
    enqueueMessage({
      type: "workspace-directory-entries-request",
      requestId,
      directoryPath,
      directoriesOnly: true,
    });
  });
}

const themeMediaQuery = matchMedia("(prefers-color-scheme: dark)");
const buildFlavor: "prod" | "dev" | "agent" | string = "prod";
const browserBasePath = getDocumentBasePath();

window.addEventListener("popstate", () => {
  dispatchNavigateToRoute(
    mapBrowserPathToRoute(window.location.pathname, browserBasePath),
  );
});

Object.assign(globalThis, {
  process: {
    argv: [],
    arch: "arm64",
    platform: "darwin",
    versions: { ...electronVersions },
  },
});

window.__ELECTRON_SHIM__ = ((): ElectronShimState => {
  const mobileMediaQuery = matchMedia("(max-width: 768px)");
  const initialRoute = mapBrowserPathToInitialRoute(
    window.location.pathname,
    window.location.search,
    browserBasePath,
  );

  if (initialRoute.browserPath) {
    window.history.pushState(undefined, "", initialRoute.browserPath);
  }

  const electronShim: ElectronShimState = {
    // The deployed wrapper revision is independent of the Desktop version.
    webBuildRevision: __CODEX_WEB_REVISION__,
    withBrowserServices(services) {
      // Desktop now calls a service instead of sending a picker IPC message.
      // Keep the host's RPC methods intact, including non-enumerable ones.
      // Only the native dialog needs a browser implementation in this tab.
      const workspace = services.desktopWorkspace;
      const attachments = services.fileAttachments;
      const desktopWindow = services.desktopWindow;
      const openLink = async ({ url }: { url: string }): Promise<void> => {
        window.open(url, "_blank", "noopener,noreferrer");
      };
      const pickDirectory = () =>
        openSelectWorkspaceRootDialog({
          listDirectory: requestWorkspaceDirectoryEntries,
          mode: "pick",
        });
      return {
        ...services,
        // The workspace is a record of methods, but fileAttachments is
        // itself a callable RPC stub. Preserve its remote methods and disposal.
        fileAttachments:
          typeof attachments === "function" || isRecord(attachments)
            ? new Proxy(attachments, {
                get(target, key) {
                  if (key === "pickFiles") {
                    return (request: Parameters<typeof pickBrowserFiles>[0] = {}) =>
                      pickBrowserFiles(request, pickDirectory);
                  }
                  return Reflect.get(target, key);
                },
              })
            : attachments,
        desktopWorkspace: isRecord(workspace)
          ? new Proxy(workspace, {
              get(target, key) {
                if (key === "pickRoot") {
                  return async () => {
                    const root = await pickDirectory();
                    if (root) {
                      emitRendererEvent("codex_desktop:message-for-view", [
                        { type: "workspace-root-option-picked", root },
                      ]);
                    }
                  };
                }
                return Reflect.get(target, key);
              },
            })
          : workspace,
        // The Desktop bundle now uses this service for external links. Keep
        // the other host methods (including non-enumerable RPC methods) intact.
        desktopWindow:
          typeof desktopWindow === "function" || isRecord(desktopWindow)
            ? new Proxy(desktopWindow, {
                get(target, key) {
                  if (key === "openLink") return openLink;
                  return Reflect.get(target, key);
                },
              })
            : { openLink },
        clipboard: {
          async readText(): Promise<string> {
            return navigator.clipboard.readText();
          },
          async writeText(text: string): Promise<void> {
            await navigator.clipboard.writeText(text);
          },
        },
      };
    },
    overrideAdapter: {
      getDynamicConfigOverride(evaluation) {
        if (evaluation.name !== "72216192") {
          return null;
        }

        // The complete translation catalog ships with the web bundle. Statsig
        // normally enables it remotely, but an intentionally isolated deployment
        // has no configuration response and otherwise remains English forever.
        const value = {
          ...evaluation.value,
          enable_i18n: true,
        };
        return {
          ...evaluation,
          value,
          get(key, fallback) {
            return key in value ? value[key] : fallback;
          },
        };
      },
      getGateOverride(evaluation) {
        // Keep the external-host connection settings available without Statsig.
        if (evaluation.name === "4114442250" || evaluation.name === "2911712394") {
          return {
            ...evaluation,
            value: true,
          };
        }

        if (evaluation.name === "1042620455") {
          // Remote control (Slingshot).
          return {
            ...evaluation,
            value: true,
          };
        }

        return null;
      },
    },
    initialRoute: initialRoute.memoryPath,
    initialSidebarState: !mobileMediaQuery.matches,
    onMemoryNavigationChanged(navigation) {
      const path = navigation.location.pathname;
      if (
        navigation.action !== "POP" &&
        mobileMediaQuery.matches &&
        shouldCloseSidebarForMemoryPath(path)
      ) {
        electronShim.closeSidebar?.();
      }

      const browserPath = mapMemoryPathToBrowserPath(path, browserBasePath);
      if (browserPath == null) {
        return;
      }

      if (browserPath.titleChange) {
        document.title = browserPath.titleChange;
      }

      if (window.location.pathname === browserPath.path) {
        window.history.replaceState(undefined, "", browserPath.path);
        return;
      }

      window.history.pushState(undefined, "", browserPath.path);
    },
  };

  return electronShim;
})();

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (channel === "codex_desktop:message-from-view" && args.length === 1) {
      if (
        isRecord(args[0]) &&
        args[0].type === "electron-window-focus-request"
      ) {
        // Startup may subscribe after the browser's initial focus event. Answer
        // its explicit query locally through the same channel as later updates;
        // the hidden backend window cannot supply this tab's actual focus.
        emitRendererEvent("codex_desktop:message-for-view", [
          browserWindowFocus(document),
        ]);
        return Promise.resolve(undefined);
      }
      // Legacy bundle compatibility: newer bundles call desktopWindow.openLink.
      if (isOpenInBrowserMessage(args[0])) {
        window.open(args[0].url, "_blank", "noopener,noreferrer");
        // Forwarding this request would also open Desktop's browser panel.
        return Promise.resolve();
      }

      if (isLocalFilePickerMessage(args[0])) {
        return handleLocalFilePickerMessage(args[0]);
      }

      if (isUnhandledAddWorkspaceRootOptionMessage(args[0])) {
        const message = args[0];
        return openSelectWorkspaceRootDialog({
          listDirectory: requestWorkspaceDirectoryEntries,
        }).then((root) => {
          if (!root) {
            return undefined;
          }

          return invokeMain(channel, [{ ...message, root }]);
        });
      }
    }

    return invokeMain(channel, args);
  },
  on(channel: string, listener: IpcListener): unknown {
    addIpcListener(channel, listener);
    return this;
  },
  once(channel: string, listener: IpcListener): unknown {
    const wrapped: IpcListener = (event, ...args) => {
      this.removeListener(channel, wrapped);
      listener(event, ...args);
    };
    addIpcListener(channel, wrapped);
    return this;
  },
  addListener(channel: string, listener: IpcListener): unknown {
    addIpcListener(channel, listener);
    return this;
  },
  removeListener(channel: string, listener: IpcListener): unknown {
    rendererListeners.get(channel)?.delete(listener);
    return this;
  },
  off(channel: string, listener: IpcListener): unknown {
    return this.removeListener(channel, listener);
  },
  send(channel: string, ...args: unknown[]): void {
    enqueueMessage({
      type: "ipc-renderer-send",
      channel,
      args,
    });
  },
  postMessage(
    channel: string,
    message: unknown,
    transfer?: Transferable[],
  ): void {
    enqueueMessage({
      type: "ipc-renderer-post-message",
      channel,
      message,
      portIds: exportMessagePorts(transfer ?? []),
    });
  },
  sendSync(channel: string, ..._args: unknown[]): unknown {
    if (channel === "codex_desktop:get-preload-bootstrap-info") {
      return {
        buildFlavor,
        displays: [
          {
            widthDip: window.screen.width,
            heightDip: window.screen.height,
            scaleFactor: window.devicePixelRatio,
          },
        ],
        sentryInitOptions: {
          codexAppSessionId: "42626fde-7064-471f-b44d-b1a7ad849c7f",
          buildFlavor,
          buildNumber: null,
          appVersion: __CODEX_APP_VERSION__,
          enabled: false,
        },
        initialAppearance: {
          systemThemeVariant: themeMediaQuery.matches ? "dark" : "light",
          reducedMotionPreference: "system",
          opaqueWindowSurfaceEnabled: true,
        },
        initialSwitchStatus: null,
      };
    }

    if (channel === "codex_desktop:get-build-flavor") {
      return buildFlavor;
    }

    if (channel === "codex_desktop:get-uses-owl-app-shell") {
      return false;
    }

    if (channel === "codex_desktop:get-shared-object-snapshot") {
      return {
        host_config: { id: "local", display_name: "Local", kind: "local" },
        remote_ssh_connections: [],
        remote_wsl_connections: [],
        remote_control_connections_state: {
          available: false,
          accessRequired: false,
          authRequired: false,
          clientAuthorized: false,
        },
        local_remote_control_client_id: null,
        pending_worktrees: [],
      };
    }

    if (
      channel === "codex_desktop:get-initial-sidebar-bootstrap" ||
      channel === "codex_desktop:take-initial-switch-status"
    ) {
      return null;
    }

    if (channel === "codex_desktop:get-system-theme-variant") {
      return themeMediaQuery.matches ? "dark" : "light";
    }

    return unimplemented(`ipcRenderer.sendSync(${channel})`);
  },
};

// Each tab owns these listeners for its lifetime. Keep Desktop informed after
// the initial query without sharing focus state between clients of the backend.
installBrowserWindowFocus(window, document, (message) => {
  emitRendererEvent("codex_desktop:message-for-view", [message]);
});

ensureSocket();

export const contextBridge = {
  exposeInMainWorld(_key: string, _api: unknown): void {
    Reflect.set(window, _key, _api);
  },
};

export const webUtils = {
  getPathForFile(_file: File): string | null {
    // Browser files have no trusted host path. Let Desktop fall back to
    // reading their bytes, including for drag-and-drop and clipboard images.
    return null;
  },
};

export const webFrame = {};
