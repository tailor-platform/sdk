import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { ExecutorTargetType } from "@tailor-platform/tailor-proto/executor_resource_pb";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
  PageDirection,
} from "@tailor-platform/tailor-proto/resource_pb";
import { z } from "zod";
import {
  durationArg,
  nonNegativeIntArg,
  type Order,
  pagedLogArgs,
  parseDuration,
  toPageDirection,
  workspaceArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, isCLIError } from "#/cli/errors/errors";
import { type CLIWarning, recordWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import {
  collectFunctionExecutionLogs,
  formatFunctionLogMessages,
  functionExecutionStatusToString,
  type FunctionLogEntryInfo,
  isFunctionExecutionTerminalStatus,
} from "#/cli/function/function-execution";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchAll, fetchPaged, isRequestFailure } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { formatWaitError, pollOnce, sendUntilAborted, sleep } from "#/cli/platform/wait-error";
import { formatKeyValueTable } from "#/cli/ui/format";
import { logger, styles } from "#/cli/ui/logger";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import { getWorkflowExecutionWith } from "#/cli/workflow/executions";
import { waitForExecution } from "#/cli/workflow/start";
import {
  type WorkflowJobExecutionKindInfo,
  workflowJobExecutionLabel,
} from "#/cli/workflow/transform";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  classifyExecutorJobStatus,
  EXECUTOR_JOB_STATUS_FILTER_NAMES,
  executorTargetTypeToString,
  parseExecutorJobStatus,
} from "./status";
import {
  type ExecutorJobListInfo,
  type ExecutorJobInfo,
  type ExecutorJobAttemptInfo,
  toExecutorJobListInfo,
  toExecutorJobInfo,
  toExecutorJobAttemptInfo,
} from "./transform";
import { type ExecutorJobWatchProgressEvent } from "./watch-events";
import { renderExecutorJobWatch, renderExecutorJobWatchOnRequest } from "./watch-progress";

function isPlatformFailure(error: unknown): boolean {
  return isRequestFailure(error) || isCLIError(error);
}

type ExecutorLike = {
  name: string;
};

export type ListExecutorJobsTypedOptions<E extends ExecutorLike = ExecutorLike> = {
  executor: E;
  status?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
};

export type GetExecutorJobTypedOptions<E extends ExecutorLike = ExecutorLike> = {
  executor: E;
  jobId: string;
  attempts?: boolean | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
};

export type WatchExecutorJobTypedOptions<E extends ExecutorLike = ExecutorLike> = {
  executor: E;
  jobId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  interval?: number | undefined;
  timeout?: number | undefined;
  logs?: boolean | undefined;
  /**
   * @deprecated since NEXT_RELEASE — pass `onProgress` and print the events instead; until v3 removes it, `true` still prints the progress to stderr. codemod: v3/cli-wait-show-progress
   */
  showProgress?: boolean | undefined;
  /** Stops watching when it aborts; the call then rejects with its reason. The job and its downstream execution keep running. */
  signal?: AbortSignal | undefined;
  /** Called with each change the watch observes; see {@link ExecutorJobWatchProgressEvent}. An error it throws, or a rejection of a promise it returns, is logged as a warning, once per call, and does not end the watch; the promise is not awaited. */
  onProgress?: ((event: ExecutorJobWatchProgressEvent) => void) | undefined;
};

export interface ExecutorJobDetailInfo extends ExecutorJobInfo {
  attempts?: ExecutorJobAttemptInfo[] | undefined;
}

interface WorkflowJobLog {
  jobExecutionId: string;
  /**
   * @deprecated since 2.43.0 — the Platform is retiring this value, so this is never set; use `kind` for the job function name or wait key and `jobExecutionId` to identify the job instead. codemod: none (no automatic migration exists)
   */
  jobName?: string | undefined;
  kind: WorkflowJobExecutionKindInfo;
  logs?: string | undefined;
  logEntries?: FunctionLogEntryInfo[] | undefined;
  result?: string | undefined;
}

export interface WatchExecutorJobResult {
  job: ExecutorJobDetailInfo;
  targetType: string;
  elapsedMs: number;
  attempts: number;
  timedOut: boolean;
  lastError: string | null;
  workflowExecutionId?: string | undefined;
  workflowStatus?: string | undefined;
  workflowJobLogs?: WorkflowJobLog[] | undefined;
  functionExecutionId?: string | undefined;
  functionStatus?: string | undefined;
  functionLogs?: string | undefined;
  functionLogEntries?: FunctionLogEntryInfo[] | undefined;
  /** Why the downstream execution or its logs could not be read; left out when nothing failed. */
  warnings?: CLIWarning[] | undefined;
}

function createUnknownExecutorJob(executorName: string, jobId: string): ExecutorJobDetailInfo {
  return {
    id: jobId,
    executorName,
    status: "UNKNOWN",
    scheduledAt: "N/A",
    createdAt: "N/A",
    updatedAt: "N/A",
  };
}

/**
 * List executor jobs for a given executor.
 *
 * Returns at most `options.limit` items. When `limit` is omitted or 0 the
 * function pages through every job. The CLI caps this at 50 by default
 * via `pagedLogArgs`; programmatic callers that want the same cap should
 * pass `limit: 50` explicitly.
 * @param options - Options for listing executor jobs
 * @returns List of executor job information
 */
export async function listExecutorJobs<E extends ExecutorLike>(
  options: ListExecutorJobsTypedOptions<E>,
): Promise<ExecutorJobListInfo[]> {
  return await listExecutorJobsWith(defaultCliDeps, options);
}

async function listExecutorJobsWith<E extends ExecutorLike>(
  deps: CliDeps,
  options: ListExecutorJobsTypedOptions<E>,
): Promise<ExecutorJobListInfo[]> {
  return await withCallSignal(options.signal, async (call) => {
    const executorName = options.executor.name;
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });

    const filters: ReturnType<typeof create<typeof FilterSchema>>[] = [];

    if (options.status) {
      const statusValue = parseExecutorJobStatus(options.status);
      filters.push(
        create(FilterSchema, {
          condition: create(ConditionSchema, {
            field: "status",
            operator: Condition_Operator.EQ,
            value: { kind: { case: "numberValue", value: statusValue } },
          }),
        }),
      );
    }

    const filter = filters.length > 0 ? create(FilterSchema, { and: filters }) : undefined;

    const pageDirection = toPageDirection(options.order ?? "desc");

    try {
      const jobs = await fetchPaged(
        async (pageToken, pageSize) => {
          const { jobs, nextPageToken } = await client.listExecutorJobs(
            omitUndefined({
              workspaceId,
              executorName,
              pageToken,
              pageSize,
              pageDirection,
              filter,
            }),
          );
          return [jobs, nextPageToken];
        },
        { limit: options.limit },
      );

      return jobs.map(toExecutorJobListInfo);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "EXECUTOR_NOT_FOUND",
          message: `Executor '${executorName}' not found.`,
          cause: error,
        });
      }
      throw error;
    }
  });
}

/**
 * Get details of a specific executor job.
 * @param options - Options for getting executor job details
 * @returns Executor job detail information
 */
export async function getExecutorJob<E extends ExecutorLike>(
  options: GetExecutorJobTypedOptions<E>,
): Promise<ExecutorJobDetailInfo> {
  return await getExecutorJobWith(defaultCliDeps, options);
}

async function getExecutorJobWith<E extends ExecutorLike>(
  deps: CliDeps,
  options: GetExecutorJobTypedOptions<E>,
): Promise<ExecutorJobDetailInfo> {
  return await withCallSignal(options.signal, async (call) => {
    const executorName = options.executor.name;
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });

    try {
      const { job } = await client.getExecutorJob({
        workspaceId,
        executorName,
        jobId: options.jobId,
      });

      if (!job) {
        throw CLIError({
          code: "EXECUTOR_JOB_NOT_FOUND",
          message: `Job '${options.jobId}' not found.`,
        });
      }

      const jobInfo = toExecutorJobInfo(job);

      if (options.attempts) {
        const attempts = await fetchAll(async (pageToken, maxPageSize) => {
          const { attempts, nextPageToken } = await client.listExecutorJobAttempts({
            workspaceId,
            jobId: options.jobId,
            pageToken,
            pageSize: maxPageSize,
            pageDirection: PageDirection.DESC,
          });
          return [attempts, nextPageToken];
        });

        return {
          ...jobInfo,
          attempts: attempts.map(toExecutorJobAttemptInfo),
        };
      }

      return jobInfo;
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "EXECUTOR_JOB_NOT_FOUND",
          message: `Job '${options.jobId}' not found for executor '${executorName}'.`,
          cause: error,
        });
      }
      throw error;
    }
  });
}

/**
 * Watch an executor job until completion, including downstream executions. It prints no progress
 * unless the deprecated `showProgress` asks: pass `onProgress` to follow the watch. Aborting
 * `signal` stops watching; it cancels neither the job nor its downstream execution.
 * @param options - Options for watching executor job
 * @returns Result including job details and downstream execution info
 */
export async function watchExecutorJob<E extends ExecutorLike>(
  options: WatchExecutorJobTypedOptions<E>,
): Promise<WatchExecutorJobResult> {
  return await watchExecutorJobWith(defaultCliDeps, options);
}

/**
 * {@link watchExecutorJob} with the given Platform access.
 * @param deps - Platform access
 * @param options - Options for watching executor job
 * @returns Result including job details and downstream execution info
 */
export async function watchExecutorJobWith<E extends ExecutorLike>(
  deps: CliDeps,
  options: WatchExecutorJobTypedOptions<E>,
): Promise<WatchExecutorJobResult> {
  return await renderExecutorJobWatchOnRequest(options, (onProgress) =>
    withCollectedWarnings(() => watchExecutorJobReporting(deps, { ...options, onProgress })),
  );
}

async function watchExecutorJobReporting<E extends ExecutorLike>(
  deps: CliDeps,
  options: WatchExecutorJobTypedOptions<E>,
): Promise<WatchExecutorJobResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const onProgress = guardProgressListener(options.onProgress);
  const executorName = options.executor.name;
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
    signal,
  });

  const interval = options.interval ?? 3000;
  const timeout = options.timeout;
  const startedAt = Date.now();

  let attempts = 0;
  let lastError: string | null = null;

  type WatchExecutorJobResultBase = Omit<
    WatchExecutorJobResult,
    "elapsedMs" | "attempts" | "timedOut" | "lastError" | "warnings"
  >;

  const remainingTimeout = (): number | undefined => {
    if (timeout === undefined) {
      return undefined;
    }
    return timeout - (Date.now() - startedAt);
  };

  const withWaitMetadata = (
    result: WatchExecutorJobResultBase,
    timedOut: boolean,
  ): WatchExecutorJobResult => {
    signal?.throwIfAborted();
    return {
      ...result,
      elapsedMs: Date.now() - startedAt,
      attempts,
      timedOut,
      lastError,
    };
  };

  const timeoutResult = (
    targetType: string,
    job: Awaited<ReturnType<typeof client.getExecutorJob>>["job"],
  ): WatchExecutorJobResult =>
    withWaitMetadata(
      {
        job: job ? toExecutorJobInfo(job) : createUnknownExecutorJob(executorName, options.jobId),
        targetType,
      },
      true,
    );

  const recordNotTracked = (
    target: "workflow" | "function",
    executionId: string,
    error: unknown,
  ): void => {
    signal?.throwIfAborted();
    if (!isPlatformFailure(error)) throw error;
    recordWarning({
      type: "downstreamExecutionNotTracked",
      message: `Could not track ${target} execution: ${formatWaitError(error)}`,
      context: {
        executor: executorName,
        jobId: options.jobId,
        target,
        executionId,
        error: errorToJson(error).error,
      },
    });
  };

  // Get executor details to determine target type
  const executorRequest = { workspaceId, name: executorName };
  const { executor } = await sendUntilAborted(
    () =>
      signal
        ? client.getExecutorExecutor(executorRequest, { signal })
        : client.getExecutorExecutor(executorRequest),
    signal,
  );

  if (!executor) {
    throw CLIError({
      code: "EXECUTOR_NOT_FOUND",
      message: `Executor '${executorName}' not found.`,
    });
  }

  const targetType = executor.targetType;
  const targetTypeStr = executorTargetTypeToString(targetType);

  // Phase 1: Wait for executor job to complete
  let job: Awaited<ReturnType<typeof client.getExecutorJob>>["job"];
  while (true) {
    signal?.throwIfAborted();
    const remainingMs = remainingTimeout();
    if (remainingMs !== undefined && remainingMs <= 0) {
      return timeoutResult(targetTypeStr, job);
    }

    attempts += 1;
    const request = { workspaceId, executorName, jobId: options.jobId };
    const polled = await pollOnce(
      () => (signal ? client.getExecutorJob(request, { signal }) : client.getExecutorJob(request)),
      signal,
    );
    if ("failure" in polled) {
      lastError = polled.failure;
      onProgress({ type: "pollFailed", target: "job", error: lastError });
    } else {
      job = polled.response.job;
      if (!job) {
        throw CLIError({
          code: "EXECUTOR_JOB_NOT_FOUND",
          message: `Job '${options.jobId}' not found.`,
        });
      }
      lastError = null;
      onProgress({ type: "polled", target: "job" });

      if (classifyExecutorJobStatus(job.status) !== "transient") {
        break;
      }
    }

    const nextRemainingMs = remainingTimeout();
    if (nextRemainingMs !== undefined && nextRemainingMs <= 0) {
      return timeoutResult(targetTypeStr, job);
    }

    await sleep(
      nextRemainingMs === undefined ? interval : Math.min(interval, nextRemainingMs),
      signal,
    );
  }

  const jobInfo = toExecutorJobInfo(job);
  onProgress({ type: "jobCompleted", job: { ...jobInfo } });

  // Get attempts to find operationReference
  const attemptRecords = await fetchAll(async (pageToken, maxPageSize) => {
    const request = {
      workspaceId,
      jobId: options.jobId,
      pageToken,
      pageSize: maxPageSize,
      pageDirection: PageDirection.DESC,
    };
    const { attempts: jobAttempts, nextPageToken } = await sendUntilAborted(
      () =>
        signal
          ? client.listExecutorJobAttempts(request, { signal })
          : client.listExecutorJobAttempts(request),
      signal,
    );
    return [jobAttempts, nextPageToken];
  });

  const attemptInfos = attemptRecords.map(toExecutorJobAttemptInfo);
  const jobDetail: ExecutorJobDetailInfo = {
    ...jobInfo,
    attempts: attemptInfos,
  };

  const latestAttempt = attemptInfos[0];
  const operationReference = latestAttempt?.operationReference;

  // Phase 2: Based on target type, wait for the downstream execution
  if (operationReference) {
    switch (targetType) {
      case ExecutorTargetType.WORKFLOW: {
        try {
          const workflowTimeout = remainingTimeout();
          if (workflowTimeout !== undefined && workflowTimeout <= 0) {
            return withWaitMetadata(
              {
                job: jobDetail,
                targetType: targetTypeStr,
                workflowExecutionId: operationReference,
              },
              true,
            );
          }

          onProgress({
            type: "downstreamStarted",
            target: "workflow",
            executionId: operationReference,
          });
          const executionResult = await waitForExecution({
            client,
            workspaceId,
            executionId: operationReference,
            interval,
            timeout: workflowTimeout,
            trackJobs: true,
            signal,
            onProgress: (event) =>
              onProgress({ type: "workflow", executionId: operationReference, event }),
          });
          attempts += executionResult.attempts;
          lastError = executionResult.lastError;

          // Fetch logs if requested
          let workflowJobLogs: WorkflowJobLog[] | undefined;
          if (options.logs) {
            signal?.throwIfAborted();
            try {
              const { execution: execWithLogs } = await getWorkflowExecutionWith(deps, {
                executionId: operationReference,
                workspaceId: options.workspaceId,
                profile: options.profile,
                logs: true,
                signal,
              });
              if (execWithLogs.jobDetails) {
                workflowJobLogs = execWithLogs.jobDetails
                  .filter((job) => job.logs || job.result)
                  .map((job) => ({
                    jobExecutionId: job.id,
                    kind: job.kind,
                    logs: job.logs,
                    logEntries: job.logEntries,
                    result: job.result,
                  }));
              }
            } catch (error) {
              if (!isPlatformFailure(error)) throw error;
              recordWarning({
                type: "workflowLogsNotFetched",
                message: `Could not fetch workflow execution logs: ${formatWaitError(error)}`,
                context: {
                  workflowExecutionId: operationReference,
                  error: errorToJson(error).error,
                },
              });
            }
          }

          return withWaitMetadata(
            {
              job: jobDetail,
              targetType: targetTypeStr,
              workflowExecutionId: operationReference,
              workflowStatus: executionResult.status,
              workflowJobLogs,
            },
            executionResult.timedOut,
          );
        } catch (error) {
          recordNotTracked("workflow", operationReference, error);
          return withWaitMetadata(
            {
              job: jobDetail,
              targetType: targetTypeStr,
              workflowExecutionId: operationReference,
            },
            false,
          );
        }
      }

      case ExecutorTargetType.FUNCTION:
      case ExecutorTargetType.JOB_FUNCTION:
        {
          onProgress({
            type: "downstreamStarted",
            target: "function",
            executionId: operationReference,
          });

          try {
            let functionStatus: string | undefined;
            while (true) {
              signal?.throwIfAborted();
              const functionTimeout = remainingTimeout();
              if (functionTimeout !== undefined && functionTimeout <= 0) {
                return withWaitMetadata(
                  {
                    job: jobDetail,
                    targetType: targetTypeStr,
                    functionExecutionId: operationReference,
                    functionStatus,
                  },
                  true,
                );
              }

              attempts += 1;
              const request = { workspaceId, executionId: operationReference };
              const polled = await pollOnce(
                () =>
                  signal
                    ? client.getFunctionExecution(request, { signal })
                    : client.getFunctionExecution(request),
                signal,
              );
              if ("failure" in polled) {
                lastError = polled.failure;
                onProgress({ type: "pollFailed", target: "function", error: lastError });
              } else {
                const { execution } = polled.response;
                if (!execution) {
                  throw CLIError({
                    code: "FUNCTION_EXECUTION_NOT_FOUND",
                    message: `Function execution '${operationReference}' not found.`,
                  });
                }

                lastError = null;
                functionStatus = functionExecutionStatusToString(execution.status);
                onProgress({ type: "polled", target: "function" });

                if (isFunctionExecutionTerminalStatus(execution.status)) {
                  const functionLogs = options.logs
                    ? collectFunctionExecutionLogs(execution.logEntries)
                    : undefined;
                  return withWaitMetadata(
                    {
                      job: jobDetail,
                      targetType: targetTypeStr,
                      functionExecutionId: operationReference,
                      functionStatus,
                      functionLogs: functionLogs?.logs,
                      functionLogEntries: functionLogs?.logEntries,
                    },
                    false,
                  );
                }
              }

              const nextFunctionTimeout = remainingTimeout();
              if (nextFunctionTimeout !== undefined && nextFunctionTimeout <= 0) {
                return withWaitMetadata(
                  {
                    job: jobDetail,
                    targetType: targetTypeStr,
                    functionExecutionId: operationReference,
                    functionStatus,
                  },
                  true,
                );
              }

              await sleep(
                nextFunctionTimeout === undefined
                  ? interval
                  : Math.min(interval, nextFunctionTimeout),
                signal,
              );
            }
          } catch (error) {
            recordNotTracked("function", operationReference, error);
            return withWaitMetadata(
              {
                job: jobDetail,
                targetType: targetTypeStr,
                functionExecutionId: operationReference,
              },
              false,
            );
          }
        }
        break;
      default:
        // WEBHOOK, TAILOR_GRAPHQL, or unknown - no downstream execution to track
        break;
    }
  }

  return withWaitMetadata({ job: jobDetail, targetType: targetTypeStr }, false);
}

/**
 * Build the failure for an executor job wait result.
 * @param result - Executor job wait result
 * @returns Coded failure, or undefined when the wait succeeded
 */
export function getExecutorWaitFailure(result: WatchExecutorJobResult): CLIError | undefined {
  const context = {
    jobId: result.job.id,
    status: result.job.status,
    workflowExecutionId: result.workflowExecutionId,
    functionExecutionId: result.functionExecutionId,
  };
  if (result.timedOut) {
    return CLIError({
      code: "EXECUTOR_WAIT_TIMEOUT",
      message: `Timed out waiting for executor job '${result.job.id}'. Last status: ${result.job.status}.`,
      context,
    });
  }
  if (result.job.status === "FAILED" || result.job.status === "CANCELED") {
    return CLIError({
      code: "EXECUTOR_JOB_FAILED",
      message: `Executor job '${result.job.id}' completed with status ${result.job.status}.`,
      context,
    });
  }
  if (result.workflowStatus === "FAILED") {
    return CLIError({
      code: "WORKFLOW_EXECUTION_FAILED",
      message: `Workflow execution '${result.workflowExecutionId}' failed.`,
      context,
    });
  }
  if (result.workflowStatus === "CANCELED") {
    return CLIError({
      code: "WORKFLOW_EXECUTION_CANCELED",
      message: `Workflow execution '${result.workflowExecutionId}' was canceled.`,
      context,
    });
  }
  if (result.functionStatus === "FAILED") {
    return CLIError({
      code: "FUNCTION_EXECUTION_FAILED",
      message: `Function execution '${result.functionExecutionId}' failed.`,
      context,
    });
  }
  if (result.functionStatus === "CANCELED") {
    return CLIError({
      code: "FUNCTION_EXECUTION_CANCELED",
      message: `Function execution '${result.functionExecutionId}' was canceled.`,
      context,
    });
  }
  return undefined;
}

/**
 * Build a user-facing failure message for an executor job wait result.
 * @param result - Executor job wait result
 * @returns Failure message, or undefined when the wait succeeded
 */
export function getExecutorWaitFailureMessage(result: WatchExecutorJobResult): string | undefined {
  return getExecutorWaitFailure(result)?.message;
}

function printJobWithAttempts(job: ExecutorJobDetailInfo): void {
  // Print job summary
  const summaryData: [string, string][] = [
    ["id", job.id],
    ["executorName", job.executorName],
    ["status", job.status],
    ["scheduledAt", job.scheduledAt],
    ["createdAt", job.createdAt],
    ["updatedAt", job.updatedAt],
  ];
  logger.log(formatKeyValueTable(summaryData));

  // Print attempts
  if (job.attempts && job.attempts.length > 0) {
    logger.log(styles.bold("\nAttempts:"));
    for (const attempt of job.attempts) {
      logger.log(styles.info(`\n--- Attempt ${attempt.id} ---`));
      logger.log(`  Status: ${attempt.status}`);
      logger.log(`  Started: ${attempt.startedAt}`);
      logger.log(`  Finished: ${attempt.finishedAt}`);

      if (attempt.error) {
        logger.log(styles.error("\n  Error:"));
        const errorLines = attempt.error.split("\n");
        for (const line of errorLines) {
          logger.log(`    ${line}`);
        }
      }
    }
  }
}

/**
 * Print the workflow or function execution an executor job started, with its logs when fetched.
 * @param result - Executor job wait result
 */
export function printDownstreamExecution(result: WatchExecutorJobResult): void {
  if (result.workflowExecutionId) {
    logger.log(styles.bold("\nWorkflow Execution:"));
    logger.log(`  ID: ${result.workflowExecutionId}`);
    if (result.workflowStatus) {
      logger.log(`  Status: ${result.workflowStatus}`);
    }
    if (result.workflowJobLogs && result.workflowJobLogs.length > 0) {
      for (const jobLog of result.workflowJobLogs) {
        const name = workflowJobExecutionLabel({ id: jobLog.jobExecutionId, kind: jobLog.kind });
        const heading =
          jobLog.kind.type === "unknown" ? name : `${name} (${jobLog.jobExecutionId})`;
        logger.log(styles.bold(`\n  Job: ${heading}`));
        const logs = formatFunctionLogMessages(jobLog.logEntries);
        if (logs) {
          logger.log(styles.dim("    Logs:"));
          for (const line of logs.split("\n")) {
            logger.log(`      ${line}`);
          }
        }
        if (jobLog.result) {
          logger.log(styles.dim("    Result:"));
          try {
            const parsed = JSON.parse(jobLog.result);
            const formatted = JSON.stringify(parsed, null, 2);
            for (const line of formatted.split("\n")) {
              logger.log(`      ${line}`);
            }
          } catch {
            logger.log(`      ${jobLog.result}`);
          }
        }
      }
    }
  }
  if (result.functionExecutionId) {
    logger.log(styles.bold("\nFunction Execution:"));
    logger.log(`  ID: ${result.functionExecutionId}`);
    if (result.functionStatus) {
      logger.log(`  Status: ${result.functionStatus}`);
    }
    const logs = formatFunctionLogMessages(result.functionLogEntries);
    if (logs) {
      logger.log(styles.dim("  Logs:"));
      for (const line of logs.split("\n")) {
        logger.log(`    ${line}`);
      }
    }
  }
}

export const jobsCommand = defineAppCommand({
  name: "jobs",
  description: "List or get executor jobs.",
  examples: [
    {
      cmd: "my-executor",
      desc: "List jobs for an executor (default: 50 jobs)",
    },
    { cmd: "my-executor --limit 10", desc: "Limit the number of jobs" },
    { cmd: "my-executor -s RUNNING", desc: "Filter by status" },
    { cmd: "my-executor <job-id>", desc: "Get job details" },
    {
      cmd: "my-executor <job-id> --attempts",
      desc: "Get job details with attempts",
    },
    { cmd: "my-executor <job-id> -W", desc: "Wait for job to complete" },
    {
      cmd: "my-executor <job-id> -W -l",
      desc: "Wait for job with logs",
    },
  ],
  args: z.strictObject({
    ...workspaceArgs,
    "executor-name": arg(z.string(), {
      positional: true,
      description: "Executor name",
    }),
    "job-id": arg(z.string().optional(), {
      positional: true,
      description: "Job ID (if provided, shows job details)",
    }),
    status: arg(z.string().optional(), {
      alias: "s",
      description: `Filter by status (${EXECUTOR_JOB_STATUS_FILTER_NAMES.join(", ")}) (list mode only)`,
    }),
    attempts: arg(z.boolean().default(false), {
      description: "Show job attempts (only with job ID) (detail mode only)",
    }),
    wait: arg(z.boolean().default(false), {
      alias: "W",
      description:
        "Wait for job completion and downstream execution (workflow/function) if applicable (detail mode only)",
    }),
    interval: arg(durationArg.default("3s"), {
      alias: "i",
      description: "Polling interval when using --wait (e.g., '3s', '500ms', '1m')",
    }),
    timeout: arg(durationArg.default("5m"), {
      alias: "t",
      description: "Maximum time to wait when using --wait (e.g., '30s', '5m')",
    }),
    ...pagedLogArgs,
    limit: arg(nonNegativeIntArg.default(50), {
      description: "Maximum number of jobs to list (0: unlimited, default: 50) (list mode only)",
    }),
    logs: arg(z.boolean().default(false), {
      alias: "l",
      description: "Display function execution logs after completion (requires --wait)",
    }),
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const deps = cliDeps(args);
    const jobId = args.jobId;
    if (jobId) {
      if (args.wait) {
        const result = await renderExecutorJobWatch((onProgress) =>
          watchExecutorJobWith(deps, {
            executor: { name: args.executorName },
            jobId,
            workspaceId: args["workspace-id"],
            profile: args.profile,
            interval: parseDuration(args.interval),
            timeout: parseDuration(args.timeout),
            logs: args.logs,
            onProgress,
          }),
        );

        // Print result
        if (!jsonOutput) {
          logger.log(styles.bold(`Target Type: ${result.targetType}\n`));
          printJobWithAttempts(result.job);
          printDownstreamExecution(result);
        } else {
          logger.out(result);
        }
        const failure = getExecutorWaitFailure(result);
        if (failure) {
          throw failure;
        }
        return;
      }

      const job = await getExecutorJobWith(deps, {
        executor: { name: args.executorName },
        jobId,
        attempts: args.attempts,
        workspaceId: args["workspace-id"],
        profile: args.profile,
      });
      if (args.attempts && !jsonOutput) {
        printJobWithAttempts(job);
      } else {
        logger.out(job);
      }
    } else {
      if (args.wait) {
        logger.warn("--wait flag is ignored in list mode. Specify a job ID to wait.");
      }
      const listed = await fetchWithinLimit(args.limit, (limit) =>
        listExecutorJobsWith(deps, {
          executor: { name: args.executorName },
          status: args.status,
          order: args.order,
          limit,
          workspaceId: args["workspace-id"],
          profile: args.profile,
        }),
      );
      const jobs = listed.items;
      logger.out(jobs);
      await reportTruncation(listed, args.limit);
    }
  },
});
