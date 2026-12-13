import Module from "node:module";
import path from "node:path";
import { execFileWithOptionalTools, spawnWithOptionalTools } from "./optional-tools";

import workerThreads, { type WorkerOptions } from "node:worker_threads";

const workerPreloadPath = path.join(__dirname, "electron/worker-preload.js");

const desktopWorkerThreads = {
  ...workerThreads,
  Worker: new Proxy(workerThreads.Worker, {
    construct(target, args, newTarget) {
      const options: WorkerOptions | undefined = args[1];
      const execArgv = options?.execArgv ?? process.execArgv;
      if (!execArgv.includes(workerPreloadPath)) {
        args[1] = {
          ...options,
          execArgv: [...execArgv, "--require", workerPreloadPath],
        } satisfies WorkerOptions;
      }
      return Reflect.construct(target, args, newTarget);
    },
  }),
};

export function installModuleAliasHook(): void {
  const moduleWithLoad = Module as typeof Module & {
    _load: (
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean,
    ) => unknown;
  };
  const originalLoad = moduleWithLoad._load;
  // Desktop modules need the optional-command boundary. Other server modules
  // must keep Node's native child_process behavior, so scope the alias by the
  // requiring module's path instead of changing the global export.
  const desktopRoot = path.resolve(__dirname, "../../scratch/asar") + path.sep;
  const childProcess = originalLoad.call(moduleWithLoad, "node:child_process", module, false) as object;
  const desktopChildProcess = Object.create(childProcess) as Record<string, unknown>;
  desktopChildProcess.spawn = spawnWithOptionalTools;
  desktopChildProcess.execFile = execFileWithOptionalTools;

  moduleWithLoad._load = function moduleAliasLoad(
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
  ): unknown {
    if (
      (request === "child_process" || request === "node:child_process") &&
      parent?.filename?.startsWith(desktopRoot)
    ) {
      return desktopChildProcess;
    }
    if (request === "original-fs") {
      return originalLoad.call(this, "node:fs", parent, isMain);
    }

    if (
      (request === "node:worker_threads" || request === "worker_threads") &&
      parent?.filename?.startsWith(desktopRoot)
    ) {
      return desktopWorkerThreads;
    }

    if (request === "electron") {
      return originalLoad.call(this, path.resolve(
        path.resolve(__dirname, "../.."),
        "src/server/electron/index.js",
      ), parent, isMain);
    }

    return originalLoad.call(this, request, parent, isMain);
  };
}
