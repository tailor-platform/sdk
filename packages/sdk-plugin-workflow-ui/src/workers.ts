import * as fs from "node:fs";
import { Worker } from "node:worker_threads";
import { selectionEnv } from "@tailor-platform/shared/workspace-selection";
import * as path from "pathe";
import type { CatalogWorkflow } from "./catalog-model";
import type { CatalogWorkerMessage, RunWorkerMessage } from "./protocol";
import type { StartRunner } from "./runs";

const STOP_TIMEOUT_MS = 120_000;
const ANALYSIS_TIMEOUT_MS = 300_000;

/**
 * Run each workflow job in a worker thread of its own, so it sees the files as they are now and
 * project code that calls `process.exit()` ends the thread and not Studio.
 * @param buildRoot - Directory inside the project that holds each thread's build output
 * @returns A runner for the runs
 */
export function createWorkerRunner(buildRoot: string): StartRunner {
  return (input, emit) => {
    fs.mkdirSync(buildRoot, { recursive: true });
    const buildDir = fs.mkdtempSync(path.join(buildRoot, "run-"));
    const removeBuildDir = () => fs.rmSync(buildDir, { recursive: true, force: true });
    process.once("exit", removeBuildDir);
    const worker = new Worker(new URL("./run-worker.js", import.meta.url), {
      workerData: input,
      env: { ...selectionEnv(input, process.env), TAILOR_BUILD_OUTPUT_DIR: buildDir },
    });
    let stopTimer: NodeJS.Timeout | undefined;
    let reported = false;
    worker.on("message", (message: RunWorkerMessage) => {
      reported ||= message.type === "finished" || message.type === "error";
      emit(message);
    });
    worker.on("error", (error: Error) => {
      reported = true;
      emit({ type: "error", message: error.message });
    });
    const exited = new Promise<void>((resolve) => {
      worker.on("exit", () => {
        clearTimeout(stopTimer);
        process.off("exit", removeBuildDir);
        removeBuildDir();
        if (!reported) emit({ type: "exit" });
        resolve();
      });
    });
    return {
      exited,
      stop: () => {
        worker.postMessage({ type: "stop" });
        stopTimer ??= setTimeout(() => void worker.terminate(), STOP_TIMEOUT_MS);
      },
    };
  };
}

/**
 * Read the workflows of the project from the files as they are now.
 * @param signal - Ends the analysis when it aborts
 * @returns The workflows
 */
export async function loadCatalogInWorker(signal: AbortSignal): Promise<CatalogWorkflow[]> {
  const worker = new Worker(new URL("./catalog-worker.js", import.meta.url));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(ANALYSIS_TIMEOUT_MS)]);
  const terminate = () => void worker.terminate();
  deadline.addEventListener("abort", terminate, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      worker.on("message", (message: CatalogWorkerMessage) => {
        if (message.type === "catalog") resolve(message.workflows);
        else reject(new Error(message.message));
      });
      worker.on("error", reject);
      worker.on("exit", () => reject(new Error("The analysis ended without a result.")));
    });
  } finally {
    deadline.removeEventListener("abort", terminate);
  }
}
