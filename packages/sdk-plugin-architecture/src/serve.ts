import * as fs from "node:fs";
import * as http from "node:http";
import { arg, configArg, defineAppCommand, loadConfig, logger } from "@tailor-platform/sdk/cli";
import { openBrowser } from "@tailor-platform/shared/open-browser";
import { guardRequest } from "@tailor-platform/shared/request-guard";
import { rescanIntervalFromEnv } from "@tailor-platform/shared/watch-polling";
import * as path from "pathe";
import { z } from "zod";
import { watch, type FSWatcher } from "zygiella";
import { analyzeInChildProcess } from "./fresh-analysis";
import { createArchitectureUiHandler } from "./ui-handler";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const LOCAL_HOST = "127.0.0.1";
const IGNORED_DIRS = new Set(["node_modules", ".git", ".tailor"]);

type AnalysisResult = { graph: AppGraph } | { error: Error };

interface LatestAnalysis {
  /** Request a new analysis; requests from now on get its result. */
  refresh(): void;
  /** Result of the most recently requested analysis. */
  latest(): Promise<AppGraph>;
}

function shutDownError(): Error {
  return new Error("Architecture analysis stopped because the server is shutting down.");
}

function settleOnAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(shutDownError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Keep the result of the most recently requested analysis, running one at a time. A
 * refresh during a run queues a single rerun that starts once the run settles, and the
 * superseded result is dropped, so a request never gets output older than its change.
 * Once `signal` aborts, the running analysis gets an aborted signal, no analysis starts
 * again, and requests reject.
 * @param analyze - Runs one analysis, stopping when the signal it gets aborts
 * @param onResult - Called with each settled result that has no rerun queued behind it
 * @param signal - Shutdown signal
 * @returns The analysis holder
 */
export function createLatestAnalysis(
  analyze: (signal?: AbortSignal) => Promise<AppGraph>,
  onResult: (result: AnalysisResult) => void = () => {},
  signal?: AbortSignal,
): LatestAnalysis {
  let current: Promise<AnalysisResult> | undefined;
  let running = false;
  let rerunPending = false;
  const stopped = () => signal?.aborted === true;
  const run = async (): Promise<AnalysisResult> => {
    for (;;) {
      let result: AnalysisResult;
      try {
        result = { graph: await analyze(signal) };
      } catch (error) {
        result = { error: error instanceof Error ? error : new Error(String(error)) };
      }
      if (stopped()) {
        running = false;
        return { error: shutDownError() };
      }
      if (!rerunPending) {
        running = false;
        try {
          onResult(result);
        } catch {
          // A failing listener must not change what latest() returns.
        }
        return result;
      }
      rerunPending = false;
    }
  };
  const refresh = () => {
    if (stopped()) return;
    if (running) {
      rerunPending = true;
      return;
    }
    running = true;
    current = run();
  };
  return {
    refresh,
    async latest() {
      if (stopped()) throw shutDownError();
      if (!current) refresh();
      for (;;) {
        const waiting = current!;
        const result = await settleOnAbort(waiting, signal);
        if (waiting !== current) continue;
        if ("error" in result) throw result.error;
        return result.graph;
      }
    },
  };
}

function realpathOrSelf(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * List the project source files the graph points at that lie outside the project directory,
 * such as shared code in a sibling workspace package, which the directory watch does not see.
 * @param graph - Analysis result
 * @param projectDir - Directory the config file is in
 * @returns Absolute paths, each once
 */
export function outsideSourceFiles(graph: AppGraph, projectDir: string): string[] {
  const base = realpathOrSelf(projectDir);
  const refs = [
    ...graph.nodes.flatMap((node) => [node.source, ...(node.unresolved ?? [])]),
    ...graph.edges.map((edge) => edge.source),
  ];
  const files = new Set<string>();
  for (const ref of refs) {
    if (!ref) continue;
    const file = path.resolve(base, ref.file);
    if (path.relative(base, file).startsWith("..")) files.add(file);
  }
  return [...files];
}

/**
 * Decide which paths under the project the watcher skips: dependencies, VCS data and
 * the build output, where the analysis itself writes its bundle cache.
 * @param projectDir - Directory being watched
 * @param buildOutputDir - Build output directory to skip in addition to `.tailor`
 * @returns Predicate for zygiella's `ignored`
 */
export function watchIgnored(
  projectDir: string,
  buildOutputDir?: string,
): (file: string) => boolean {
  const outputDir = buildOutputDir === undefined ? undefined : path.resolve(buildOutputDir);
  return (file) => {
    const resolved = path.resolve(file);
    if (
      outputDir !== undefined &&
      (resolved === outputDir || resolved.startsWith(`${outputDir}/`))
    ) {
      return true;
    }
    return path
      .relative(projectDir, resolved)
      .split("/")
      .some((segment) => IGNORED_DIRS.has(segment));
  };
}

type UiHandler = ReturnType<typeof createArchitectureUiHandler>;

async function respond(
  handler: UiHandler,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  port: number,
): Promise<void> {
  const aborted = new AbortController();
  res.on("close", () => aborted.abort());
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const request = new Request(new URL(req.url ?? "/", `http://${LOCAL_HOST}`), {
    method: req.method ?? "GET",
    headers,
    signal: aborted.signal,
  });
  const response = guardRequest(request, { port }) ?? (await handler(request, { basePath: "/" }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/**
 * Create the HTTP server that serves the viewer to the local machine only: requests whose
 * Host header or fetch site is not local are rejected before reaching the handler.
 * @param handler - Handler that answers the viewer's requests
 * @returns The server, not yet listening
 */
export function createArchitectureServer(handler: UiHandler): http.Server {
  const server = http.createServer((req, res) => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    respond(handler, req, res, port).catch(() => res.destroy());
  });
  return server;
}

async function listen(server: http.Server, port: number): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOCAL_HOST, () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to determine the architecture server address."));
        return;
      }
      resolve(`http://${LOCAL_HOST}:${address.port}`);
    });
  });
}

/**
 * Watch the project directory and call `onChange` once after a burst of changes.
 * @param projectDir - Directory being watched
 * @param onChange - Called after the files stop changing
 * @returns The watcher, which the caller closes
 */
export function watchProject(projectDir: string, onChange: () => void): FSWatcher {
  const watcher = watch(projectDir, {
    ignored: watchIgnored(projectDir, process.env.TAILOR_BUILD_OUTPUT_DIR),
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 100 },
    rescanInterval: rescanIntervalFromEnv(process.env),
  });
  let debounceTimer: NodeJS.Timeout | undefined;
  const schedule = (changedPath: string) => {
    logger.info(`Changed: ${path.relative(process.cwd(), changedPath)}`, { mode: "stream" });
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(onChange, 150);
  };
  watcher.on("add", schedule);
  watcher.on("change", schedule);
  watcher.on("unlink", schedule);
  watcher.on("error", (error) => {
    logger.error(`Architecture watcher error: ${String(error)}`, { mode: "stream" });
  });
  return watcher;
}

export function watchNewFiles(
  watcher: { add: (paths: string[]) => unknown },
  known: Set<string>,
  files: readonly string[],
): void {
  const added = files.filter((file) => !known.has(file));
  if (added.length === 0) return;
  for (const file of added) known.add(file);
  watcher.add(added);
}

/**
 * Watch a file again after it is deleted, so recreating it triggers a change.
 * @param watcher - Watcher that reports the deletion
 * @param files - Absolute paths of the files to keep watching
 */
export function keepWatching(watcher: FSWatcher, files: ReadonlySet<string>): void {
  watcher.on("unlink", (file) => {
    if (files.has(path.resolve(file))) watcher.add(file);
  });
}

export const architectureServeCommand = defineAppCommand({
  name: "serve",
  description: "Serve the architecture viewer locally, re-analyzing when project files change.",
  args: z.strictObject({
    ...configArg,
    port: arg(z.coerce.number().int().min(0).max(65535).default(0), {
      description: "Local server port (0 selects a free port)",
    }),
    open: arg(z.boolean().default(false), {
      description: "Open the architecture viewer in the default browser",
    }),
  }),
  gracefulShutdown: true,
  run: async (args) => {
    const stopRequested = new Promise<void>((resolve) => {
      args.$signal?.addEventListener("abort", () => resolve(), { once: true });
    });

    const { config } = await loadConfig(args.config);
    const projectDir = path.dirname(path.resolve(config.path));
    const outsideFiles = new Set<string>();
    const watching: { watcher?: FSWatcher } = {};
    const analysis = createLatestAnalysis(
      (signal) =>
        analyzeInChildProcess({
          ...(args.config ? { configPath: args.config } : {}),
          ...(signal ? { signal } : {}),
        }),
      (result) => {
        if ("graph" in result) {
          const files = outsideSourceFiles(result.graph, projectDir);
          if (watching.watcher) watchNewFiles(watching.watcher, outsideFiles, files);
          else for (const file of files) outsideFiles.add(file);
          logger.success("Analyzed the architecture.", { mode: "stream" });
        } else {
          logger.error("Failed to analyze the architecture.", { mode: "stream" });
          logger.error(result.error.message);
        }
      },
      args.$signal,
    );

    const handler = createArchitectureUiHandler({ analyze: () => analysis.latest() });
    const server = createArchitectureServer(handler);
    const url = `${await listen(server, args.port)}/?watch=1`;
    analysis.refresh();
    const watcher = watchProject(projectDir, () => analysis.refresh());
    watching.watcher = watcher;
    watcher.add([...outsideFiles]);
    keepWatching(watcher, outsideFiles);

    logger.newline();
    if (logger.jsonMode) {
      logger.out({ url });
    } else {
      logger.success("Architecture server started.");
      logger.out(url);
    }

    if (args.open) await openBrowser(url, (message) => logger.warn(message));

    await stopRequested;
    try {
      await watcher.close();
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    logger.info("Architecture server stopped.");
  },
});
