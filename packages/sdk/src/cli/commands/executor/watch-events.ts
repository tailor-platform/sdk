import type { WorkflowWaitProgressEvent } from "#/cli/workflow/waiter";
import type { ExecutorJobInfo } from "./transform";

/**
 * What `watchExecutorJob()` reports while it watches, discriminated by `type`:
 * - `polled`: a poll read the executor job (`target: "job"`) or its downstream function execution (`target: "function"`).
 * - `pollFailed`: such a poll failed with a transient error, which the next poll retries.
 * - `jobCompleted`: the executor job left its pending and running statuses.
 * - `downstreamStarted`: the watch started waiting for the workflow or function execution the job started.
 * - `workflow`: a progress event of the downstream workflow execution's wait.
 */
export type ExecutorJobWatchProgressEvent =
  | { type: "polled"; target: "job" | "function" }
  | { type: "pollFailed"; target: "job" | "function"; error: string }
  | { type: "jobCompleted"; job: ExecutorJobInfo }
  | { type: "downstreamStarted"; target: "workflow" | "function"; executionId: string }
  | { type: "workflow"; executionId: string; event: WorkflowWaitProgressEvent };
