import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
} from "@tailor-platform/tailor-proto/resource_pb";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { type Order, toPageDirection } from "#/cli/args/args";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, collectWarnings, recordWarning } from "#/cli/errors/warnings";
import {
  collectFunctionExecutionLogs,
  formatFunctionLogLines,
  type FunctionLogEntryInfo,
} from "#/cli/function/function-execution";
import { withCallSignal } from "#/cli/platform/call-signal";
import {
  fetchAll,
  fetchPaged,
  getOrNull,
  getOrThrow,
  isRequestFailure,
} from "#/cli/platform/client";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { parseProtoEnumName, protoEnumNames } from "#/cli/platform/proto-enum";
import { sendUntilAborted } from "#/cli/platform/wait-error";
import { formatKeyValueTable } from "#/cli/ui/format";
import { styles, logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { type WorkflowWaitUntil } from "./status";
import {
  type WorkflowExecutionInfo,
  type WorkflowJobExecutionInfo,
  toWorkflowExecutionInfo,
  toWorkflowJobExecutionInfo,
  workflowJobExecutionLabel,
} from "./transform";
import {
  type WaitWorkflowExecutionOptions,
  waitForWorkflowExecution,
  type WorkflowWaitResult,
} from "./waiter";
import type { FunctionExecution } from "@tailor-platform/tailor-proto/function_resource_pb";

type WorkflowLike = {
  name: string;
};

export type ListWorkflowExecutionsTypedOptions<W extends WorkflowLike = WorkflowLike> = {
  workflow?: W | undefined;
  status?: string | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
};

export interface GetWorkflowExecutionOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  interval?: number | undefined;
  timeout?: number | undefined;
  until?: WorkflowWaitUntil | undefined;
  logs?: boolean | undefined;
  /** Stops the call, rejecting with the signal's reason. The returned `wait()` takes its own. */
  signal?: AbortSignal | undefined;
}

export interface WorkflowExecutionDetailInfo extends WorkflowExecutionInfo {
  jobDetails?:
    | (WorkflowJobExecutionInfo & {
        logs?: string | undefined;
        logEntries?: FunctionLogEntryInfo[] | undefined;
        result?: string | undefined;
      })[]
    | undefined;
  /** Why the logs of some job executions could not be read; those jobs come without logs. */
  warnings?: CLIWarning[] | undefined;
}

export interface WorkflowExecutionWaitInfo extends WorkflowExecutionDetailInfo {
  statusClass: WorkflowWaitResult["statusClass"];
  elapsedMs: number;
  attempts: number;
  timedOut: boolean;
  lastError: string | null;
}

/** Options of the `wait()` that {@link getWorkflowExecution} returns. */
export type WorkflowExecutionWaitOptions = Pick<
  WaitWorkflowExecutionOptions,
  "signal" | "onProgress"
>;

export interface GetWorkflowExecutionResult {
  execution: WorkflowExecutionDetailInfo;
  /** Waits for the execution, printing no progress, and reads it again with the same `logs`. */
  wait: (options?: WorkflowExecutionWaitOptions) => Promise<WorkflowExecutionWaitInfo>;
}

function parseStatus(status: string): WorkflowExecution_Status {
  const parsed = parseProtoEnumName(WorkflowExecution_Status, status);
  if (parsed === undefined) {
    throw CLIError({
      code: "WORKFLOW_STATUS_INVALID",
      message: `Invalid status: ${status}. Valid values: ${protoEnumNames(WorkflowExecution_Status).join(", ")}`,
      command: "workflow executions",
    });
  }
  return parsed;
}

function startOrFinishTime(execution: WorkflowExecutionInfo): number {
  return (execution.startedAt ?? execution.finishedAt)?.getTime() ?? Infinity;
}

function precedes(candidate: number, current: number, order: Order): boolean {
  return order === "asc" ? candidate < current : candidate > current;
}

function mergeByStartOrFinishTime(
  lists: WorkflowExecutionInfo[][],
  order: Order,
  limit: number | undefined,
): WorkflowExecutionInfo[] {
  const cursors = lists.map((items) => ({ items, index: 0 }));
  const merged: WorkflowExecutionInfo[] = [];
  while (!limit || merged.length < limit) {
    let next: { cursor: (typeof cursors)[number]; execution: WorkflowExecutionInfo } | undefined;
    for (const cursor of cursors) {
      const execution = cursor.items[cursor.index];
      if (
        execution &&
        (!next || precedes(startOrFinishTime(execution), startOrFinishTime(next.execution), order))
      ) {
        next = { cursor, execution };
      }
    }
    if (!next) break;
    merged.push(next.execution);
    next.cursor.index++;
  }
  return merged;
}

/**
 * List workflow executions with optional filters.
 *
 * Returns at most `options.limit` items. When `limit` is omitted or 0 the
 * function pages through every execution. The CLI caps this at 50 by
 * default via `pagedLogArgs`; programmatic callers that want the same
 * cap should pass `limit: 50` explicitly.
 *
 * Without `options.workflow`, it lists the executions of every workflow in the
 * workspace: executions of different workflows are interleaved by start time,
 * or by finish time for one that finished without starting, while each
 * workflow's executions keep their creation order. An execution that has
 * neither started nor finished counts as newer than every started or finished
 * one.
 * @param options - Workflow execution listing options
 * @returns List of workflow executions
 */
export async function listWorkflowExecutions<W extends WorkflowLike>(
  options?: ListWorkflowExecutionsTypedOptions<W>,
): Promise<WorkflowExecutionInfo[]> {
  return await listWorkflowExecutionsWith(defaultCliDeps, options);
}

/**
 * {@link listWorkflowExecutions} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workflow execution listing options
 * @returns List of workflow executions
 */
export async function listWorkflowExecutionsWith<W extends WorkflowLike>(
  deps: CliDeps,
  options?: ListWorkflowExecutionsTypedOptions<W>,
): Promise<WorkflowExecutionInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const workflowName = options?.workflow?.name;
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options?.profile,
      workspaceId: options?.workspaceId,
      call,
    });

    const filters: ReturnType<typeof create<typeof FilterSchema>>[] = [];

    if (options?.status) {
      const statusValue = parseStatus(options.status);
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

    const filter =
      filters.length > 0
        ? create(FilterSchema, {
            and: filters,
          })
        : undefined;

    const order = options?.order ?? "desc";
    const pageDirection = toPageDirection(order);
    const listExecutionsOf = async (name: string) => {
      const executions = await fetchPaged(
        async (pageToken, pageSize) => {
          const { executions, nextPageToken } = await client.listWorkflowExecutions(
            omitUndefined({
              workspaceId,
              workflowName: name,
              pageToken,
              pageSize,
              pageDirection,
              filter,
            }),
          );
          return [executions, nextPageToken];
        },
        { limit: options?.limit },
      );
      return executions.map(toWorkflowExecutionInfo);
    };

    if (workflowName !== undefined) {
      return await listExecutionsOf(workflowName);
    }

    const workflows = await fetchAll(async (pageToken, pageSize) => {
      const { workflows, nextPageToken } = await client.listWorkflows({
        workspaceId,
        pageToken,
        pageSize,
      });
      return [workflows, nextPageToken];
    });
    const lists = await Promise.all(
      workflows.map(
        async (workflow) => (await getOrNull(() => listExecutionsOf(workflow.name))) ?? [],
      ),
    );
    return mergeByStartOrFinishTime(lists, order, options?.limit);
  });
}

/**
 * Get a single workflow execution with optional logs.
 * @param options - Workflow execution lookup options
 * @returns Workflow execution with optional logs
 */
export async function getWorkflowExecution(
  options: GetWorkflowExecutionOptions,
): Promise<GetWorkflowExecutionResult> {
  return await getWorkflowExecutionWith(defaultCliDeps, options);
}

/**
 * {@link getWorkflowExecution} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workflow execution lookup options
 * @returns Workflow execution with optional logs
 */
export async function getWorkflowExecutionWith(
  deps: CliDeps,
  options: GetWorkflowExecutionOptions,
): Promise<GetWorkflowExecutionResult> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
    signal: options.signal,
  });

  async function fetchFunctionExecution(
    functionExecutionId: string,
    signal: AbortSignal | undefined,
  ): Promise<FunctionExecution | undefined> {
    try {
      const request = { workspaceId, executionId: functionExecutionId };
      const { execution } = await (signal
        ? client.getFunctionExecution(request, { signal })
        : client.getFunctionExecution(request));
      return execution;
    } catch (error) {
      signal?.throwIfAborted();
      if (!isRequestFailure(error)) throw error;
      if (!(error instanceof ConnectError && error.code === Code.NotFound)) {
        recordWarning({
          type: "workflowLogsNotFetched",
          message: `Could not fetch logs for function execution '${functionExecutionId}': ${error.message}`,
          context: {
            workflowExecutionId: options.executionId,
            functionExecutionId,
            error: errorToJson(error).error,
          },
        });
      }
      return undefined;
    }
  }

  async function fetchExecutionWithLogs(
    executionId: string,
    includeLogs: boolean,
    signal: AbortSignal | undefined,
  ): Promise<WorkflowExecutionDetailInfo> {
    const request = { workspaceId, executionId };
    const execution = await getOrThrow(
      async () =>
        (
          await sendUntilAborted(
            () =>
              signal
                ? client.getWorkflowExecution(request, { signal })
                : client.getWorkflowExecution(request),
            signal,
          )
        ).execution,
      {
        code: "WORKFLOW_EXECUTION_NOT_FOUND",
        message: `Execution '${executionId}' not found.`,
        context: { executionId },
      },
    );

    const result: WorkflowExecutionDetailInfo = toWorkflowExecutionInfo(execution);

    if (includeLogs && execution.jobExecutions.length > 0) {
      const { value: jobDetails, warnings } = await collectWarnings(() =>
        Promise.all(
          execution.jobExecutions.map(async (job) => {
            const jobInfo = toWorkflowJobExecutionInfo(job);
            if (job.executionId) {
              const functionExecution = await fetchFunctionExecution(job.executionId, signal);
              if (functionExecution) {
                return {
                  ...jobInfo,
                  ...collectFunctionExecutionLogs(functionExecution.logEntries),
                  result: functionExecution.result || undefined,
                };
              }
            }
            return jobInfo;
          }),
        ),
      );
      result.jobDetails = jobDetails;
      if (warnings.length > 0) result.warnings = warnings;
    }

    return result;
  }

  async function waitForCompletion(
    waitOptions?: WorkflowExecutionWaitOptions,
  ): Promise<WorkflowExecutionWaitInfo> {
    const interval = options.interval ?? 3000;
    const waitResult = await waitForWorkflowExecution({
      client,
      workspaceId,
      executionId: options.executionId,
      interval,
      timeout: options.timeout,
      until: options.until ?? "terminal",
      signal: waitOptions?.signal,
      onProgress: waitOptions?.onProgress,
    });
    const execution = await fetchExecutionWithLogs(
      options.executionId,
      options.logs ?? false,
      waitOptions?.signal,
    );
    waitOptions?.signal?.throwIfAborted();
    return {
      ...execution,
      statusClass: waitResult.statusClass,
      elapsedMs: waitResult.elapsedMs,
      attempts: waitResult.attempts,
      timedOut: waitResult.timedOut,
      lastError: waitResult.lastError,
    };
  }

  const execution = await fetchExecutionWithLogs(
    options.executionId,
    options.logs ?? false,
    options.signal,
  );

  return {
    execution,
    wait: waitForCompletion,
  };
}

/**
 * Print the warnings of a workflow execution read with its logs, or of an executor job watch.
 * @param execution - The execution or watch result that collected the warnings
 */
export function printExecutionWarnings(
  execution: Pick<WorkflowExecutionDetailInfo, "warnings">,
): void {
  for (const warning of execution.warnings ?? []) logger.warn(warning.message);
}

/**
 * Print a workflow execution and its logs in a human-readable format.
 * @param execution - Workflow execution detail info
 */
export function printExecutionWithLogs(execution: WorkflowExecutionDetailInfo): void {
  // Helper to format Date as ISO string or "N/A"
  const formatDate = (date: Date | null): string => (date ? date.toISOString() : "N/A");

  // Print execution summary
  const summaryData: [string, string][] = [
    ["id", execution.id],
    ["workflowName", execution.workflowName],
    ["status", execution.status],
    ["jobExecutions", execution.jobExecutions.toString()],
    ["startedAt", formatDate(execution.startedAt)],
    ["finishedAt", formatDate(execution.finishedAt)],
  ];
  logger.out(formatKeyValueTable(summaryData));

  // Print job details with logs
  if (execution.jobDetails && execution.jobDetails.length > 0) {
    logger.log(styles.bold("\nJob Executions:"));
    for (const job of execution.jobDetails) {
      logger.log(styles.info(`\n--- ${workflowJobExecutionLabel(job)} ---`));
      if (job.kind.type !== "unknown") {
        logger.log(`  ID: ${job.id}`);
      }
      logger.log(`  Status: ${job.status}`);
      logger.log(`  Started: ${formatDate(job.startedAt)}`);
      logger.log(`  Finished: ${formatDate(job.finishedAt)}`);

      const logLines = formatFunctionLogLines(job.logEntries);
      if (logLines.length > 0) {
        logger.log(styles.warning("\n  Logs:"));
        for (const line of logLines) {
          logger.log(`    ${line}`);
        }
      }

      if (job.result) {
        logger.log(styles.success("\n  Result:"));
        try {
          const parsed = JSON.parse(job.result);
          logger.log(`    ${JSON.stringify(parsed, null, 2).split("\n").join("\n    ")}`);
        } catch {
          logger.log(`    ${job.result}`);
        }
      }
    }
  }
}
