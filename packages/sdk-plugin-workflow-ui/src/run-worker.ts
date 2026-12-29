import { parentPort, workerData } from "node:worker_threads";
import {
  runWorkflowJobAsTemporaryWorkflow,
  settleCredentialRefreshes,
} from "@tailor-platform/sdk/cli";
import type { RunWorkerMessage } from "./protocol";
import type { RunJob } from "./run-model";
import type { RunnerInput } from "./runs";

if (parentPort === null) throw new Error("This module runs as a worker thread.");
const port = parentPort;

const post = (message: RunWorkerMessage) => port.postMessage(message);
const plainJobs = (jobs: unknown) => JSON.parse(JSON.stringify(jobs)) as RunJob[];

const abort = new AbortController();
port.on("message", (command: { type: "stop" }) => {
  if (command.type === "stop") abort.abort();
});

try {
  const result = await runWorkflowJobAsTemporaryWorkflow({
    ...(workerData as RunnerInput),
    signal: abort.signal,
    onProgress: (event) => {
      if (event.type === "started") post(event);
      if (event.type === "running") {
        post({ type: "jobs", jobs: plainJobs(event.jobExecutions) });
      }
    },
  });
  post({
    type: "finished",
    success: result.success,
    result: result.result,
    logs: result.logs,
    error: result.error,
    jobs: plainJobs(result.jobExecutions),
  });
} catch (error) {
  if (!abort.signal.aborted) {
    post({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      suggestion: (error as { suggestion?: string }).suggestion,
    });
  }
} finally {
  await settleCredentialRefreshes();
}
process.exit(0);
