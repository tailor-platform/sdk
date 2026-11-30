import { parentPort, workerData } from "node:worker_threads";
import { runFunctionWatch, settleCredentialRefreshes } from "@tailor-platform/sdk/cli";
import { serveWatchCommands } from "./worker-session";
import type { WatchWorkerInput } from "./watch-worker";

if (parentPort === null) throw new Error("This module runs as a worker thread.");

await serveWatchCommands({
  port: parentPort,
  input: workerData as WatchWorkerInput,
  runWatch: runFunctionWatch,
  settle: settleCredentialRefreshes,
  exit: (code) => process.exit(code),
});
