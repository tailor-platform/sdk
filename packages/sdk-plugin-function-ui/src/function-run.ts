import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { logger } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { createSyncedFiles } from "./files";
import { formatTypeScript } from "./format";
import {
  createFunctionRunHandler,
  type FunctionRunHandler,
  type FunctionRunPaths,
} from "./handler";
import { createProblemReporter } from "./problem-reporter";
import { createResultWriter } from "./result";
import { createRunSession } from "./session";
import { STARTER_ARG, STARTER_CODE } from "./starter";
import { startWatchWorker } from "./watch-worker";
import type { RunHandle, RunInput } from "./run-types";
import type { WorkspaceSelection } from "@tailor-platform/shared/workspace-selection";

const FILE_POLL_MS = 300;
const PAGE_FILE = fileURLToPath(new URL("./client/index.html", import.meta.url));
const WORKER_FILE = new URL("./worker.js", import.meta.url);

function canonicalPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

export interface FunctionRunOptions {
  projectDir: string;
  /** Edit this existing file instead of the scratch function; a relative path is taken from the working directory. */
  file?: string;
  /** Start watching as soon as the server is up. */
  watch: boolean;
  getSelection: () => WorkspaceSelection;
  onSelectionChange: (listener: () => void) => () => void;
  /** What to tell the user when no workspace is selected. */
  noWorkspaceReason: string;
  /** The built page; its `assets/` directory is served next to it. */
  pageFile?: string;
  startRun?: (input: RunInput) => RunHandle;
}

export interface FunctionRun {
  handler: FunctionRunHandler;
  /** Where the function and its argument are, relative to the project. */
  paths: FunctionRunPaths & { resultFile: string };
  /** Stops the watch and resolves once it has exited, which is after it has stored a refreshed login. */
  close: () => Promise<void>;
}

/**
 * Set up Function run: the files it edits, the watch it owns and the handler that serves its page.
 * @param options - The project, which file to edit and whether to start watching
 * @returns The handler, where the files are and a function that shuts it down
 */
export async function createFunctionRun(options: FunctionRunOptions): Promise<FunctionRun> {
  const studioDir = path.join(options.projectDir, ".tailor", "studio");
  const editsScratch = options.file === undefined;
  const file = editsScratch
    ? path.join(studioDir, "function.ts")
    : canonicalPath(path.resolve(options.file!));
  const name = path.basename(file).replace(/\.[^.]+$/, "");
  const argFile = path.join(studioDir, `${name}.arg.json5`);
  const resultFile = path.join(studioDir, `${name}.result.json`);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailor-studio-run-"));
  const runArgFile = path.join(runDir, "arg.json");

  const warn = (message: string) => logger.warn(message);
  const reportFilesProblem = createProblemReporter(warn);
  const reportResultProblem = createProblemReporter(warn);
  const files = createSyncedFiles({
    file,
    argFile,
    runArgFile,
    starter: editsScratch ? STARTER_CODE : undefined,
    starterArg: editsScratch ? STARTER_ARG : undefined,
    formatCode: formatTypeScript,
    pollMs: FILE_POLL_MS,
    onError: (error) => reportFilesProblem("Could not refresh the function files", error),
  });
  try {
    await files.init();
  } catch (error) {
    fs.rmSync(runDir, { recursive: true, force: true });
    throw error;
  }

  const session = createRunSession({
    startRun:
      options.startRun ??
      ((input) =>
        startWatchWorker(input, {
          workerFile: WORKER_FILE,
          buildRoot: path.join(studioDir, "build"),
        })),
    file,
    runArgFile,
    getSelection: options.getSelection,
    noWorkspaceReason: options.noWorkspaceReason,
  });
  const relative = (target: string) => path.relative(options.projectDir, target);
  const paths = {
    file: relative(file),
    argFile: relative(argFile),
    resultFile: relative(resultFile),
    absolute: { file, argFile, resultFile },
  };
  const pageFile = options.pageFile ?? PAGE_FILE;
  const handler: FunctionRunHandler = createFunctionRunHandler({
    loadPage: () => readFile(pageFile, "utf8"),
    assetsDir: path.join(path.dirname(pageFile), "assets"),
    files,
    session,
    paths,
  });
  const result = createResultWriter({
    file: resultFile,
    session,
    files,
    paths,
    onError: (error) => reportResultProblem("Could not write the result file", error),
  });

  files.start();
  result.start();
  const stopWatchingSelection = session.watchSelection(options.onSelectionChange);
  if (options.watch) {
    const started = session.start();
    if (!started.ok) session.fail(started.reason);
  }

  return {
    handler,
    paths,
    close: async () => {
      stopWatchingSelection();
      handler.close();
      result.close();
      fs.rmSync(runDir, { recursive: true, force: true });
      await session.stopped();
    },
  };
}
