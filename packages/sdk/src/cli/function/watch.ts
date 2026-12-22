import * as fs from "node:fs";
import * as os from "node:os";
import { rescanIntervalFromEnv } from "@tailor-platform/shared/watch-polling";
import { format } from "date-fns";
import { isEmptyObject } from "es-toolkit";
import * as path from "pathe";
import { watch } from "zygiella";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { beginUserModuleRun } from "#/cli/config/user-modules";
import { errorToJson, serializeError } from "#/cli/errors/error-json";
import { errorSuggestion, isCLIError, locatedMessage } from "#/cli/errors/errors";
import { forwardWarnings, type CLIWarning } from "#/cli/errors/warnings";
import { logger, styles } from "#/cli/ui/logger";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import {
  argumentToSend,
  displayPath,
  executeFunction,
  executionRecord,
  type FunctionRunTarget,
  type PreparedFunction,
  prepareFunction,
  printExecutionDetails,
  readFunctionArgFile,
  warnStartedJobsSkipped,
} from "./run-function";
import type { ScriptExecutionResult } from "#/cli/function/script-executor";
import type { GenerateUserTypesResult } from "#/cli/generate/type-generator";
import type { Jsonifiable } from "type-fest";

const DEBOUNCE_MS = 100;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * What a watch reports to `onEvent`, in the order it happens.
 *
 * **Beta:** This API may change in future releases.
 */
export type FunctionRunWatchEvent =
  /** The watch is set up; the first run follows unless `runOnStart` is false */
  | { type: "ready"; argFile: string }
  /** A watched file changed; a run starts once the changes stop for a moment */
  | { type: "scheduled" }
  /** A change arrived while a run was in flight; one more run starts after it */
  | { type: "queued" }
  /** A run began: the function is being read, bundled, and sent */
  | { type: "started" }
  /** The run ended: the same record `--json` writes to stdout */
  | { type: "finished"; record: FunctionRunRecord }
  /** The run could not complete: the same error envelope `--json` writes to stderr */
  | { type: "failed"; error: unknown }
  /** A run warned, as stderr also shows; it comes before the run's `finished` or `failed` */
  | { type: "warning"; warning: CLIWarning }
  /** Watching the files failed, as stderr also shows; the watch and any run in flight go on */
  | { type: "watcherFailed"; error: unknown };

/**
 * One run's result as `--json` writes it.
 *
 * **Beta:** This API may change in future releases.
 */
export type FunctionRunRecord = ReturnType<typeof executionRecord> & { executionId: string };

export interface FunctionRunWatchOptions {
  /** Function to run and the context it runs in */
  target: FunctionRunTarget;
  /** Absolute path of the `--arg-file`; a temporary argument file is created when undefined */
  argFile: string | undefined;
  /** Initial content of the temporary argument file; `{}` when undefined */
  initialArg: Jsonifiable | undefined;
  /** Receives each event instead of the run lines and the Ready line being printed */
  onEvent?: ((event: FunctionRunWatchEvent) => void) | undefined;
  /** Run once as soon as the watch is set up; true when undefined, false waits for the first change */
  runOnStart?: boolean | undefined;
  /** Hold back file changes until `resume()` is called; false when undefined */
  startPaused?: boolean | undefined;
  /** Stop on SIGINT, SIGTERM, and SIGHUP by removing the temporary argument file and exiting; true when undefined */
  handleSignals?: boolean | undefined;
  /** Closes the watch when it aborts; aborted before the watch is ready, the call rejects with its reason */
  signal: AbortSignal | undefined;
}

/** **Beta:** This API may change in future releases. */
export interface FunctionRunWatch {
  /** Settles once the watch is closed */
  readonly closed: Promise<void>;
  /** Start reacting to file changes after `startPaused`; changes made while paused run once now */
  resume(): void;
  /**
   * Stop watching, stop waiting for the run in flight, which then reports nothing, and remove the
   * temporary argument file. An execution the Platform already accepted keeps running.
   */
  close(): Promise<void>;
  /** What generating the user type definitions did while the scaffolded script's schema snapshot was checked */
  typeDefinitions?: GenerateUserTypesResult;
  /** `allowSchemaDrift` skipped the check of the scaffolded script's schema snapshot */
  schemaSnapshotCheckSkipped?: true;
}

function timestamp(): string {
  return styles.dim(format(new Date(), "yyyy-MM-dd HH:mm:ss"));
}

const comparisonKey = (filePath: string): string => path.normalize(filePath);

function realpathOrSelf(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return filePath;
    throw error;
  }
}

function createTempArgFile(initialArg: Jsonifiable | undefined): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tailor-function-run-")));
  const file = path.join(dir, "arg.json");
  fs.writeFileSync(
    file,
    `${JSON.stringify(initialArg === undefined ? {} : initialArg, null, 2)}\n`,
  );
  return file;
}

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function functionLabel(prepared: PreparedFunction): string {
  return prepared.functionType === undefined
    ? prepared.scriptName
    : `${prepared.functionType} "${prepared.functionName}"`;
}

function printStarted(prepared: PreparedFunction, executionId: string): void {
  if (logger.jsonMode) return;
  logger.log(`${timestamp()}   --> ${styles.bold(functionLabel(prepared))} [${executionId}]`);
}

function printFinished(
  prepared: PreparedFunction,
  result: ScriptExecutionResult,
  executionId: string,
): void {
  if (logger.jsonMode) {
    logger.out({ ...executionRecord(prepared, result), executionId });
    return;
  }
  const status = result.success
    ? styles.bold(styles.success("OK"))
    : styles.bold(styles.error("FAILED"));
  logger.log(
    `${timestamp()}  <--  [${status}] ${styles.bold(functionLabel(prepared))} [${executionId}]`,
  );
  printExecutionDetails(prepared, result);
}

function failureLines(error: unknown): string[] {
  if (!(error instanceof Error)) return String(error).split("\n");
  const suggestion = errorSuggestion(error);
  return [
    locatedMessage(error),
    isCLIError(error) ? error.details : undefined,
    suggestion && `${styles.info("Suggestion:")} ${suggestion}`,
  ]
    .filter((part): part is string => Boolean(part))
    .flatMap((part) => part.split("\n"));
}

function printFailure(error: unknown): void {
  if (logger.jsonMode) {
    logger.log(serializeError(error, { includeStack: logger.verbose }));
    return;
  }
  const [first, ...rest] = failureLines(error);
  logger.log(`${timestamp()}            [${styles.error("ERROR")}] ${first}`);
  for (const line of rest) {
    logger.log(`  ${line}`);
  }
  if (error instanceof Error && error.stack) {
    logger.debug(`Stack trace:\n${error.stack}`);
  }
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

/**
 * Run the function now and again whenever its file, a project file the bundle read, or the
 * argument file changes. After loading or bundling the function failed, a JavaScript or
 * TypeScript file added, changed, or removed in the project, or a JSON file added to it, also runs
 * it again. A change made while a run is in flight starts one more run after it.
 * @param options - Function to run and its argument file
 * @returns Handle that stops the watch
 */
export async function startFunctionRunWatch(
  options: FunctionRunWatchOptions,
): Promise<FunctionRunWatch> {
  const { target } = options;
  const argFile =
    options.argFile === undefined
      ? createTempArgFile(options.initialArg)
      : realpathOrSelf(options.argFile);
  const tempArgDir = options.argFile === undefined ? path.dirname(argFile) : undefined;
  const functionFile = realpathOrSelf(target.filePath);
  const projectDir = realpathOrSelf(path.dirname(target.config.path));
  const buildOutputDir = path.resolve(getDistDir());

  const removeTempArgFile = () => {
    if (tempArgDir) fs.rmSync(tempArgDir, { recursive: true, force: true });
  };
  const onStopSignal = () => {
    removeTempArgFile();
    process.exit(0);
  };
  const handleSignals = options.handleSignals ?? true;
  if (handleSignals)
    for (const signal of STOP_SIGNALS) process.prependListener(signal, onStopSignal);

  const projectKey = comparisonKey(projectDir);
  const buildOutputKey = comparisonKey(buildOutputDir);
  let watched = new Set([functionFile, argFile].map(comparisonKey));
  const skippedInProject = (file: string): boolean =>
    isInside(projectKey, file) &&
    (isInside(buildOutputKey, file) ||
      path
        .relative(projectKey, file)
        .split("/")
        .some((segment) => segment === "node_modules" || segment.startsWith(".")));
  const ignored = (reported: string): boolean => {
    const file = comparisonKey(reported);
    return !watched.has(file) && skippedInProject(file);
  };
  const watcher = watch([functionFile, argFile, projectDir], {
    ignoreInitial: true,
    ignored,
    rescanInterval: rescanIntervalFromEnv(process.env),
  });

  const given = new Set([functionFile, argFile].map(comparisonKey));
  const updateWatched = (sourceFiles: string[]) => {
    const nextFiles = [functionFile, argFile, ...sourceFiles.map(realpathOrSelf)];
    watched = new Set(nextFiles.map(comparisonKey));
    // add() takes the current content as already seen, so a save not yet reported would be lost.
    const added = nextFiles.filter((file) => {
      const key = comparisonKey(file);
      return !given.has(key) && (!isInside(projectKey, key) || skippedInProject(key));
    });
    if (added.length === 0) return;
    for (const file of added) given.add(comparisonKey(file));
    watcher.add(added);
  };

  let preparationFailed = false;
  let startedJobsWarned = false;
  let closing = false;
  const runs = new AbortController();
  const reportsEvents = options.onEvent !== undefined;
  const onEvent = guardProgressListener(options.onEvent);
  const runOnce = async () => {
    preparationFailed = true;
    onEvent({ type: "started" });
    try {
      runs.signal.throwIfAborted();
      const arg = readFunctionArgFile(argFile);
      beginUserModuleRun();
      const prepared = await prepareFunction({
        target,
        progress: (message) => logger.debug(message),
      });
      if (runs.signal.aborted) return;
      preparationFailed = false;
      if (!startedJobsWarned) startedJobsWarned = warnStartedJobsSkipped(target, prepared);
      updateWatched(prepared.sourceFiles);
      let executionId = "";
      const result = await executeFunction({
        target,
        prepared,
        arg: argumentToSend(prepared, isEmptyObject(arg.value) ? undefined : arg),
        onStart: (id) => {
          executionId = id;
          if (!reportsEvents) printStarted(prepared, id);
        },
        signal: runs.signal,
      });
      if (closing) return;
      if (reportsEvents)
        onEvent({
          type: "finished",
          record: { ...executionRecord(prepared, result), executionId },
        });
      else printFinished(prepared, result, executionId);
    } catch (error) {
      if (closing) return;
      if (reportsEvents)
        onEvent({ type: "failed", error: errorToJson(error, { includeStack: logger.verbose }) });
      else printFailure(error);
    }
  };

  let running = false;
  let pending = false;
  const cycle = async (): Promise<void> => {
    if (closing) return;
    if (running) {
      if (!pending) onEvent({ type: "queued" });
      pending = true;
      return;
    }
    running = true;
    try {
      await forwardWarnings((warning) => onEvent({ type: "warning", warning }), runOnce);
    } finally {
      running = false;
      if (pending) {
        pending = false;
        void cycle();
      }
    }
  };

  let debounceTimer: NodeJS.Timeout | undefined;
  let paused = true;
  let changedWhilePaused = false;
  const takeHeldChange = () => {
    const held = changedWhilePaused;
    changedWhilePaused = false;
    return held;
  };
  const schedule = () => {
    if (closing) return;
    if (paused) {
      changedWhilePaused = true;
      return;
    }
    onEvent({ type: "scheduled" });
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => void cycle(), DEBOUNCE_MS);
  };
  const onFileEvent = (event: "add" | "change" | "unlink", reported: string) => {
    const file = comparisonKey(reported);
    // JSON only when added: a failed run changes the JSON file its output is redirected into.
    const mayFixLoad = SOURCE_FILE.test(file) || (event === "add" && file.endsWith(".json"));
    if (watched.has(file) || (preparationFailed && mayFixLoad)) schedule();
  };
  watcher.on("add", (file) => onFileEvent("add", file));
  watcher.on("change", (file) => onFileEvent("change", file));
  watcher.on("unlink", (file) => onFileEvent("unlink", file));
  watcher.on("error", (error) => {
    onEvent({ type: "watcherFailed", error: errorToJson(error, { includeStack: logger.verbose }) });
    printFailure(error);
  });

  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const onAbort = () => void close();
  const close = async () => {
    if (closing) return await closed;
    closing = true;
    runs.abort();
    options.signal?.removeEventListener("abort", onAbort);
    clearTimeout(debounceTimer);
    if (handleSignals) for (const signal of STOP_SIGNALS) process.off(signal, onStopSignal);
    await watcher.close();
    removeTempArgFile();
    resolveClosed();
  };

  await new Promise<void>((resolve) => watcher.once("ready", () => resolve()));

  const runOnStart = options.runOnStart ?? true;
  if (!runOnStart) {
    try {
      beginUserModuleRun();
      const prepared = await prepareFunction({
        target,
        progress: (message) => logger.debug(message),
      });
      updateWatched(prepared.sourceFiles);
    } catch {
      preparationFailed = true;
    }
  }
  if (options.signal?.aborted) {
    await close();
    options.signal.throwIfAborted();
  }
  options.signal?.addEventListener("abort", onAbort);
  if (reportsEvents) {
    onEvent({ type: "ready", argFile });
  } else {
    const tty = process.stderr.isTTY ? "> " : "";
    logger.log(
      `${tty}Ready! Running ${styles.path(displayPath(target.filePath))} on every save. Edit ${styles.path(displayPath(options.argFile ?? argFile))} to change its argument (^C to quit)`,
    );
  }
  paused = options.startPaused ?? false;
  if (runOnStart) {
    takeHeldChange();
    void cycle();
  } else if (!paused && takeHeldChange()) {
    schedule();
  }

  return {
    closed,
    resume() {
      paused = false;
      if (takeHeldChange()) schedule();
    },
    close,
  };
}
