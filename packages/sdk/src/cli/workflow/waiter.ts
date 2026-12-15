import { WorkflowJobExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { CLIError } from "#/cli/errors/errors";
import { type initOperatorClient } from "#/cli/platform/client";
import { type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { pollOnce, sleep } from "#/cli/platform/wait-error";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import {
  classifyWorkflowExecutionStatus,
  hasReachedWorkflowWaitTarget,
  type WorkflowExecutionStatusClass,
  type WorkflowWaitUntil,
} from "./status";
import {
  type WorkflowExecutionInfo,
  type WorkflowJobExecutionInfo,
  toWorkflowExecutionInfo,
  toWorkflowJobExecutionInfo,
} from "./transform";
import type {
  WorkflowExecution,
  WorkflowExecution_Status,
  WorkflowJobExecution,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";

const DEFAULT_WORKFLOW_WAIT_INTERVAL_MS = 3000;

export interface WorkflowWaitOptions {
  client: Awaited<ReturnType<typeof initOperatorClient>>;
  workspaceId: string;
  executionId: string;
  interval?: number | undefined;
  timeout?: number | undefined;
  until?: WorkflowWaitUntil | undefined;
  trackJobs?: boolean | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((event: WorkflowWaitProgressEvent) => void) | undefined;
}

export interface WaitWorkflowExecutionOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  interval?: number | undefined;
  timeout?: number | undefined;
  until?: WorkflowWaitUntil | undefined;
  /**
   * @deprecated since NEXT_RELEASE — pass `onProgress` and print the events instead; until v3 removes it, `true` still prints the progress to stderr. codemod: v3/cli-wait-show-progress
   */
  showProgress?: boolean | undefined;
  /** Report the active job executions as they change, in `activeJobsChanged` progress events. Defaults to `true`. */
  trackJobs?: boolean | undefined;
  /** Stops waiting when it aborts; the call then rejects with its reason. The execution keeps running. */
  signal?: AbortSignal | undefined;
  /** Called with each change the wait observes; see {@link WorkflowWaitProgressEvent}. An error it throws, or a rejection of a promise it returns, is logged as a warning, once per call, and does not end the wait; the promise is not awaited. */
  onProgress?: ((event: WorkflowWaitProgressEvent) => void) | undefined;
}

/**
 * What a workflow wait reports while it waits, discriminated by `type`:
 * - `statusChanged`: the execution's status changed; the first poll reports the status it found.
 * - `activeJobsChanged`: the active job executions changed; `status` is the execution's. `waitWorkflowExecution()` reports it unless `trackJobs` is `false`, the `wait()` of `startWorkflow()` and `watchExecutorJob()` always do, and the `wait()` of `resumeWorkflow()` and `getWorkflowExecution()` never do.
 * - `polled`: a poll read the execution.
 * - `pollFailed`: a poll failed with a transient error, which the next poll retries.
 */
export type WorkflowWaitProgressEvent =
  | { type: "statusChanged"; status: string }
  | { type: "activeJobsChanged"; status: string; jobs: WorkflowJobExecutionInfo[] }
  | { type: "polled" }
  | { type: "pollFailed"; error: string };

export interface WorkflowWaitResult extends WorkflowExecutionInfo {
  statusClass: WorkflowExecutionStatusClass | "unknown";
  elapsedMs: number;
  attempts: number;
  timedOut: boolean;
  lastError: string | null;
}

function getActiveJobs(execution: WorkflowExecution): WorkflowJobExecution[] {
  return execution.jobExecutions.filter(
    (job) =>
      job.status === WorkflowJobExecution_Status.RUNNING ||
      job.status === WorkflowJobExecution_Status.SUSPEND ||
      job.status === WorkflowJobExecution_Status.WAITING,
  );
}

interface CreateWorkflowWaitResultOptions {
  executionId: string;
  execution: WorkflowExecution | undefined;
  until: WorkflowWaitUntil;
  startedAt: number;
  attempts: number;
  timedOut: boolean;
  lastError: string | null;
}

function createWorkflowWaitResult(options: CreateWorkflowWaitResultOptions): WorkflowWaitResult {
  const elapsedMs = Date.now() - options.startedAt;
  if (options.execution) {
    const classification = classifyWorkflowExecutionStatus(options.execution, options.until);
    return {
      ...toWorkflowExecutionInfo(options.execution),
      statusClass: classification.statusClass,
      elapsedMs,
      attempts: options.attempts,
      timedOut: options.timedOut,
      lastError: options.lastError,
    };
  }
  return {
    id: options.executionId,
    workflowName: "",
    status: "UNKNOWN",
    statusClass: "unknown",
    jobExecutions: 0,
    startedAt: null,
    finishedAt: null,
    elapsedMs,
    attempts: options.attempts,
    timedOut: options.timedOut,
    lastError: options.lastError,
  };
}

/**
 * Wait for a workflow execution to reach the requested state. Aborting the signal stops waiting; it
 * does not cancel the execution.
 * @param options - Workflow waiter options
 * @returns Final or timed-out workflow wait result
 */
export async function waitForWorkflowExecution(
  options: WorkflowWaitOptions,
): Promise<WorkflowWaitResult> {
  const { signal } = options;
  const onProgress = guardProgressListener(options.onProgress);
  const interval = options.interval ?? DEFAULT_WORKFLOW_WAIT_INTERVAL_MS;
  const until = options.until ?? "terminal";
  const startedAt = Date.now();

  let attempts = 0;
  let lastExecution: WorkflowExecution | undefined;
  let lastError: string | null = null;
  let lastStatus: WorkflowExecution_Status | undefined;
  let lastActiveJobIds: string | undefined;

  while (true) {
    signal?.throwIfAborted();
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = options.timeout === undefined ? undefined : options.timeout - elapsedMs;
    if (remainingMs !== undefined && remainingMs <= 0) {
      return createWorkflowWaitResult({
        executionId: options.executionId,
        execution: lastExecution,
        until,
        startedAt,
        attempts,
        timedOut: true,
        lastError,
      });
    }

    attempts += 1;
    const request = { workspaceId: options.workspaceId, executionId: options.executionId };
    const polled = await pollOnce(
      () =>
        signal
          ? options.client.getWorkflowExecution(request, { signal })
          : options.client.getWorkflowExecution(request),
      signal,
    );
    if ("failure" in polled) {
      lastError = polled.failure;
      onProgress({ type: "pollFailed", error: lastError });
    } else {
      const { execution } = polled.response;
      if (!execution) {
        throw CLIError({
          code: "WORKFLOW_EXECUTION_NOT_FOUND",
          message: `Execution '${options.executionId}' not found.`,
        });
      }

      lastExecution = execution;
      lastError = null;

      const classification = classifyWorkflowExecutionStatus(execution, until);
      const info = toWorkflowExecutionInfo(execution);

      if (execution.status !== lastStatus) {
        onProgress({ type: "statusChanged", status: info.status });
        lastStatus = execution.status;
      }

      if (options.trackJobs) {
        const activeJobs = getActiveJobs(execution);
        const activeJobIds = activeJobs.map((job) => job.id).join(",");
        if (activeJobIds && activeJobIds !== lastActiveJobIds) {
          onProgress({
            type: "activeJobsChanged",
            status: info.status,
            jobs: activeJobs.map(toWorkflowJobExecutionInfo),
          });
          lastActiveJobIds = activeJobIds;
        }
      }

      onProgress({ type: "polled" });

      if (
        hasReachedWorkflowWaitTarget(classification, until) ||
        classification.statusClass === "failure" ||
        (until === "suspended" && classification.statusClass === "success")
      ) {
        signal?.throwIfAborted();
        return createWorkflowWaitResult({
          executionId: options.executionId,
          execution,
          until,
          startedAt,
          attempts,
          timedOut: false,
          lastError,
        });
      }
    }

    const nextElapsedMs = Date.now() - startedAt;
    const nextRemainingMs =
      options.timeout === undefined ? undefined : options.timeout - nextElapsedMs;
    if (nextRemainingMs !== undefined && nextRemainingMs <= 0) {
      signal?.throwIfAborted();
      return createWorkflowWaitResult({
        executionId: options.executionId,
        execution: lastExecution,
        until,
        startedAt,
        attempts,
        timedOut: true,
        lastError,
      });
    }

    await sleep(
      nextRemainingMs === undefined ? interval : Math.min(interval, nextRemainingMs),
      signal,
    );
  }
}

/**
 * Wait for an existing workflow execution by ID.
 * @param deps - Platform access
 * @param options - Workflow execution wait options
 * @returns Workflow wait result
 */
export async function waitForWorkflowExecutionById(
  deps: CliDeps,
  options: WaitWorkflowExecutionOptions,
): Promise<WorkflowWaitResult> {
  options.signal?.throwIfAborted();
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
  });

  return await waitForWorkflowExecution({
    client,
    workspaceId,
    executionId: options.executionId,
    interval: options.interval,
    timeout: options.timeout,
    until: options.until,
    trackJobs: options.trackJobs,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}

/**
 * Build the failure for a workflow wait result.
 * @param result - Workflow wait result
 * @param until - Requested wait target
 * @returns Coded failure, or undefined when the wait succeeded
 */
export function getWorkflowWaitFailure(
  result: WorkflowWaitResult,
  until: WorkflowWaitUntil,
): CLIError | undefined {
  const context = { executionId: result.id, status: result.status };
  if (result.timedOut) {
    return CLIError({
      code: "WORKFLOW_WAIT_TIMEOUT",
      message: `Timed out waiting for workflow execution '${result.id}' to reach ${until}. Last status: ${result.status}.`,
      context,
    });
  }
  if (result.status === "FAILED") {
    return CLIError({
      code: "WORKFLOW_EXECUTION_FAILED",
      message: `Workflow execution '${result.id}' failed.`,
      context,
    });
  }
  if (result.status === "CANCELED") {
    return CLIError({
      code: "WORKFLOW_EXECUTION_CANCELED",
      message: `Workflow execution '${result.id}' was canceled.`,
      context,
    });
  }
  if (until === "suspended" && result.statusClass !== "suspended") {
    return CLIError({
      code: "WORKFLOW_EXECUTION_NOT_SUSPENDED",
      message: `Workflow execution '${result.id}' reached ${result.status} before suspension.`,
      context,
    });
  }
  return undefined;
}
