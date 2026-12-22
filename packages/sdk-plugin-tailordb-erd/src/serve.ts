import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { glob } from "node:fs/promises";
import {
  loadConfig,
  type LoadedConfig,
  configArg,
  defineAppCommand,
  errorToJson,
  logger,
  arg,
} from "@tailor-platform/sdk/cli";
import { startWithDeadline } from "@tailor-platform/shared/child-deadline";
import { exportFailureMessage } from "@tailor-platform/shared/export-failure";
import { startServer, type RunningServer } from "@tailor-platform/shared/local-server";
import { openBrowser } from "@tailor-platform/shared/open-browser";
import { envelopeText } from "@tailor-platform/shared/plugin-error";
import { guardRequest } from "@tailor-platform/shared/request-guard";
import { resolveStaticPath } from "@tailor-platform/shared/static-path";
import { reportOncePerLimit, rescanIntervalFromEnv } from "@tailor-platform/shared/watch-polling";
import { lookup as lookupMime } from "mime-types";
import * as path from "pathe";
import { z } from "zod";
import { watch, type FSWatcher } from "zygiella";
import { prepareErdBuildsFromContext, type ErdBuildResult } from "./export";
import { loadLocalErdSchema, type LocalErdSchemaContext } from "./local-schema";
import { initErdCommand } from "./utils";

const DEFAULT_ERD_BASE_DIR = ".tailor/erd";
const FRESH_EXPORT_TIMEOUT_MS = 60_000;

interface WatchOptions {
  configPath?: string;
  namespace?: string;
  outputDir: string;
  initialContext: LocalErdSchemaContext;
  initialResults: ErdBuildResult[];
}

interface FreshErdExportOptions {
  cliEntry?: string;
  configPath?: string;
  namespace?: string;
  outputDir: string;
  /** Stops the export child when it aborts. */
  signal?: AbortSignal;
  /** Stops the export child and fails the export once it runs this long; 60 seconds by default. */
  timeoutMs?: number;
}

interface ErdExportJsonResult {
  namespace: string;
  distDir: string;
}

interface StaticFile {
  filePath: string;
  content: Buffer<ArrayBuffer>;
}

const GLOB_CHARS = /[*?[\]{}()!+@]/;

function formatServeCommand(namespace: string): string {
  return `tailor tailordb erd serve --namespace ${namespace}`;
}

function getCacheControl(filePath: string): string {
  return filePath.endsWith(".html") || filePath.endsWith(".json")
    ? "no-cache"
    : "public, max-age=3600";
}

function resolveRequestPath(distDir: string, requestUrl: string): string | undefined {
  const resolved = resolveStaticPath(distDir, new URL(requestUrl).pathname);
  if (!resolved) return undefined;
  return resolved.decoded.endsWith("/") ? path.join(resolved.file, "index.html") : resolved.file;
}

async function readStaticFile(filePath: string): Promise<StaticFile | undefined> {
  try {
    return { filePath, content: await fs.promises.readFile(filePath) };
  } catch {
    return undefined;
  }
}

async function serveFile(distDir: string, request: Request): Promise<Response> {
  const filePath = resolveRequestPath(distDir, request.url);
  if (!filePath) {
    return new Response("Forbidden", { status: 403 });
  }

  const target =
    (await readStaticFile(filePath)) ?? (await readStaticFile(path.join(distDir, "index.html")));
  if (!target) {
    return new Response("ERD build is refreshing. Please retry.", {
      status: 503,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
        "Retry-After": "1",
      },
    });
  }

  return new Response(target.content, {
    headers: {
      "Content-Type": lookupMime(target.filePath) || "application/octet-stream",
      "Cache-Control": getCacheControl(target.filePath),
    },
  });
}

function getWatchPatterns(config: LoadedConfig, results: ErdBuildResult[]): string[] {
  const namespaces = new Set(results.map((result) => result.namespace));
  const patterns = [config.path];
  for (const namespace of namespaces) {
    const dbConfig = config.db?.[namespace];
    if (dbConfig && !("external" in dbConfig)) {
      patterns.push(...dbConfig.files);
    }
  }
  return [...new Set(patterns)];
}

function hasGlobPattern(pattern: string): boolean {
  return GLOB_CHARS.test(pattern);
}

function globBaseDir(pattern: string): string {
  const absolutePattern = path.resolve(pattern);
  const parsed = path.parse(absolutePattern);
  const relativePattern = absolutePattern.slice(parsed.root.length);
  const literalParts: string[] = [];
  for (const part of relativePattern.split(path.sep)) {
    if (!part || GLOB_CHARS.test(part)) break;
    literalParts.push(part);
  }

  const literalPath =
    literalParts.length > 0 ? path.join(parsed.root, ...literalParts) : parsed.root;
  if (!literalPath || literalPath === parsed.root) return parsed.root || process.cwd();
  if (!fs.existsSync(literalPath)) return path.dirname(literalPath);
  return fs.statSync(literalPath).isDirectory() ? literalPath : path.dirname(literalPath);
}

async function expandWatchPattern(pattern: string): Promise<string[]> {
  if (!hasGlobPattern(pattern)) {
    return [path.resolve(pattern)];
  }

  const paths = new Set<string>();
  for await (const file of glob(pattern)) {
    paths.add(path.resolve(file));
  }

  const baseDir = globBaseDir(pattern);
  if (fs.existsSync(baseDir) && fs.statSync(baseDir).isDirectory()) {
    paths.add(baseDir);
  }
  return [...paths];
}

async function resolveWatchPathsFromConfig(
  config: LoadedConfig,
  results: ErdBuildResult[],
): Promise<string[]> {
  const paths = new Set<string>();
  for (const pattern of getWatchPatterns(config, results)) {
    for (const watchPath of await expandWatchPattern(pattern)) {
      paths.add(watchPath);
    }
  }
  return [...paths];
}

export async function resolveWatchPaths(
  context: LocalErdSchemaContext,
  results: ErdBuildResult[],
): Promise<string[]> {
  return await resolveWatchPathsFromConfig(context.config, results);
}

function parseFreshErdExportResults(stdout: string): ErdBuildResult[] {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines.toReversed()) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!Array.isArray(parsed)) continue;
      return parsed.map((entry): ErdBuildResult => {
        const result = entry as Partial<ErdExportJsonResult>;
        if (typeof result.namespace !== "string" || typeof result.distDir !== "string") {
          throw new Error("Invalid ERD export JSON output.");
        }
        return {
          namespace: result.namespace,
          distDir: result.distDir,
        };
      });
    } catch {
      continue;
    }
  }
  throw new Error("Failed to parse ERD export JSON output.");
}

function freshErdExportArgs(options: FreshErdExportOptions): string[] {
  const cliEntry = options.cliEntry ?? process.argv[1];
  if (!cliEntry) {
    throw new Error("Cannot rebuild ERD schema in a fresh process: CLI entrypoint is unavailable.");
  }

  const args = [cliEntry, "export", "--output", options.outputDir, "--json"];
  if (options.configPath) {
    args.push("--config", options.configPath);
  }
  if (options.namespace) {
    args.push("--namespace", options.namespace);
  }
  return args;
}

export async function runFreshErdExport(options: FreshErdExportOptions): Promise<ErdBuildResult[]> {
  const timeoutMs = options.timeoutMs ?? FRESH_EXPORT_TIMEOUT_MS;
  return await new Promise<ErdBuildResult[]>((resolve, reject) => {
    const { child, timedOut } = startWithDeadline(
      (signal) =>
        spawn(process.execPath, freshErdExportArgs(options), {
          cwd: process.cwd(),
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
          signal,
        }),
      { signal: options.signal, timeoutMs },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    let failure: Error | undefined;
    child.on("error", (error) => {
      const reason = timedOut()
        ? new Error(
            `Fresh ERD export failed: did not finish within ${timeoutMs / 1000} seconds. Check that the config file and every file it imports or lists finish loading.`,
          )
        : error;
      if (child.pid === undefined) reject(reason);
      else failure = reason;
    });
    child.on("close", (code, signal) => {
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0) {
        const detail = exportFailureMessage(stderr) ?? signal ?? `exit code ${code}`;
        reject(new Error(`Fresh ERD export failed: ${detail}`));
        return;
      }
      try {
        resolve(parseFreshErdExportResults(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

function selectPrimaryResult(results: ErdBuildResult[]): ErdBuildResult {
  const [primary, ...rest] = results;
  if (!primary) {
    throw new Error("No ERD build results found.");
  }

  logger.info(`Serving ERD for namespace "${primary.namespace}".`);
  if (rest.length > 0) {
    const commands = rest.map((result) => `  - ${formatServeCommand(result.namespace)}`).join("\n");
    logger.warn(`Multiple namespaces found. To serve another namespace, run:\n${commands}`);
  }

  return primary;
}

export function syncWatchPaths(
  watcher: Pick<FSWatcher, "add" | "unwatch">,
  previous: readonly string[],
  next: readonly string[],
): void {
  const kept = new Set(previous);
  const wanted = new Set(next);
  const removed = previous.filter((entry) => !wanted.has(entry));
  const isUnder = (entry: string) => (dir: string) => entry.startsWith(`${dir}/`);
  const stillCovered = (entry: string) =>
    previous.filter((dir) => wanted.has(dir)).some(isUnder(entry));
  // add() takes the current content as already seen, so a save not yet reported would be lost.
  const added = next.filter(
    (entry) => !stillCovered(entry) && (!kept.has(entry) || removed.some(isUnder(entry))),
  );
  if (removed.length > 0) watcher.unwatch(removed);
  if (added.length > 0) watcher.add(added);
}

async function createErdWatcher(options: WatchOptions): Promise<FSWatcher> {
  let rebuilding = false;
  let pending = false;
  let watchPaths = await resolveWatchPaths(options.initialContext, options.initialResults);
  let importNonce = 0;

  const watcher = watch(watchPaths, {
    ignored: /node_modules/,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 100,
      pollInterval: 100,
    },
    rescanInterval: rescanIntervalFromEnv(process.env),
  });

  async function rebuild(): Promise<void> {
    if (rebuilding) {
      pending = true;
      return;
    }

    rebuilding = true;
    try {
      const results = await runFreshErdExport({
        configPath: options.configPath,
        namespace: options.namespace,
        outputDir: options.outputDir,
      });
      const { config } = await loadConfig(options.configPath, {
        importNonce: String((importNonce += 1)),
      });
      const nextWatchPaths = await resolveWatchPathsFromConfig(config, results);
      syncWatchPaths(watcher, watchPaths, nextWatchPaths);
      watchPaths = nextWatchPaths;
      logger.success(
        `Rebuilt ERD schema (${results.map((result) => result.namespace).join(", ")})`,
        {
          mode: "stream",
        },
      );
    } catch (error) {
      logger.error("Failed to rebuild ERD schema. Serving the last successful build.", {
        mode: "stream",
      });
      logger.error(
        error instanceof Error ? envelopeText(error, errorToJson).message : String(error),
      );
    } finally {
      rebuilding = false;
      if (pending) {
        pending = false;
        await rebuild();
      }
    }
  }

  let debounceTimer: NodeJS.Timeout | undefined;
  const scheduleRebuild = (changedPath: string) => {
    logger.info(`Schema source changed: ${path.relative(process.cwd(), changedPath)}`, {
      mode: "stream",
    });
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      void rebuild();
    }, 150);
  };

  watcher.on("add", scheduleRebuild);
  watcher.on("change", scheduleRebuild);
  watcher.on("unlink", scheduleRebuild);
  watcher.on(
    "error",
    reportOncePerLimit((error) => {
      logger.error(`ERD watcher error: ${String(error)}`, { mode: "stream" });
    }),
  );

  return watcher;
}

async function stopServer(server: RunningServer, watcher: FSWatcher): Promise<void> {
  try {
    await watcher.close();
  } finally {
    await server.close();
  }
  logger.info("ERD server stopped.");
}

export const erdServeCommand = defineAppCommand({
  name: "serve",
  description: "Generate and serve TailorDB ERD locally with watch reload. (beta)",
  args: z.strictObject({
    ...configArg,
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "TailorDB namespace name (uses first namespace in config if not specified)",
    }),
    port: arg(z.coerce.number().int().min(0).max(65535).default(0), {
      description:
        "Preferred local port; the next free port is used when it is taken (0 selects any free port)",
    }),
    open: arg(z.boolean().default(false), {
      description: "Open the ERD viewer in the default browser",
    }),
  }),
  gracefulShutdown: true,
  run: async (args) => {
    const stopRequested = new Promise<void>((resolve) => {
      args.$signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    initErdCommand();

    const outputDir = path.resolve(process.cwd(), DEFAULT_ERD_BASE_DIR);
    const context = await loadLocalErdSchema({
      configPath: args.config,
      namespaces: args.namespace ? [args.namespace] : undefined,
    });
    const results = prepareErdBuildsFromContext({
      context,
      namespace: args.namespace,
      outputDir,
    });
    const primary = selectPrimaryResult(results);
    const server = await startServer({
      port: args.port,
      warn: (message) => logger.warn(message),
      createHandler: (port) => (request) =>
        guardRequest(request, { port }) ?? serveFile(primary.distDir, request),
    });
    const watchUrl = `${server.url}?watch=1`;
    const watcher = await createErdWatcher({
      configPath: args.config,
      namespace: args.namespace,
      outputDir,
      initialContext: context,
      initialResults: results,
    });

    logger.newline();
    if (logger.jsonMode) {
      logger.out({
        namespace: primary.namespace,
        url: watchUrl,
        distDir: primary.distDir,
      });
    } else {
      logger.success("ERD server started.");
      logger.out(watchUrl);
    }

    if (args.open) await openBrowser(watchUrl, (message) => logger.warn(message));

    await stopRequested;
    await stopServer(server, watcher);
  },
});
