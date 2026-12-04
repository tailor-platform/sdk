import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
} from "@tailor-platform/tailor-proto/resource_pb";
import { ListWorkflowExecutionsRequestSchema } from "@tailor-platform/tailor-proto/workflow_pb";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { z } from "zod";
import {
  type Order,
  pagedLogArgs,
  parseDuration,
  toPageDirection,
  workspaceArgs,
} from "#/cli/shared/args";
import { fetchAll, fetchPaged, getOrNull } from "#/cli/shared/client";
import { defineAppCommand } from "#/cli/shared/command";
import { CLIError } from "#/cli/shared/errors";
import { formatKeyValueTable } from "#/cli/shared/format";
import {
  collectFunctionExecutionLogs,
  formatFunctionLogLines,
  type FunctionLogEntryInfo,
} from "#/cli/shared/function-execution";
import { fetchWithinLimit, reportTruncation } from "#/cli/shared/limit";
import { styles, logger } from "#/cli/shared/logger";
import { loadOperatorWorkspaceContext } from "#/cli/shared/operator-context";
import { parseProtoEnumName, protoEnumNames } from "#/cli/shared/proto-enum";
import { requestStringSchema } from "#/parser/service/common";
import { omitUndefined } from "#/utils/omit-undefined";
import { waitArgs } from "./args";
import { type WorkflowWaitUntil } from "./status";
import {
  type WorkflowExecutionInfo,
  type WorkflowJobExecutionInfo,
  toWorkflowExecutionInfo,
  toWorkflowJobExecutionInfo,
  workflowJobExecutionLabel,
} from "./transform";
import {
  getWorkflowWaitFailure,
  waitForWorkflowExecution,
  waitForWorkflowExecutionById,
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
};

export interface GetWorkflowExecutionOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  interval?: number | undefined;
  timeout?: number | undefined;
  until?: WorkflowWaitUntil | undefined;
  logs?: boolean | undefined;
}

export interface WorkflowExecutionDetailInfo extends WorkflowExecutionInfo {
  jobDetails?:
    | (WorkflowJobExecutionInfo & {
        logs?: string | undefined;
        logEntries?: FunctionLogEntryInfo[] | undefined;
        result?: string | undefined;
      })[]
    | undefined;
}

export interface WorkflowExecutionWaitInfo extends WorkflowExecutionDetailInfo {
  statusClass: WorkflowWaitResult["statusClass"];
  elapsedMs: number;
  attempts: number;
  timedOut: boolean;
  lastError: string | null;
}

export interface GetWorkflowExecutionResult {
  execution: WorkflowExecutionDetailInfo;
  wait: () => Promise<WorkflowExecutionWaitInfo>;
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
  const workflowName = options?.workflow?.name;
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options?.profile,
    workspaceId: options?.workspaceId,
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
}

/**
 * Get a single workflow execution with optional logs.
 * @param options - Workflow execution lookup options
 * @returns Workflow execution with optional logs
 */
export async function getWorkflowExecution(
  options: GetWorkflowExecutionOptions,
): Promise<GetWorkflowExecutionResult> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });

  async function fetchFunctionExecution(
    functionExecutionId: string,
  ): Promise<FunctionExecution | undefined> {
    try {
      const { execution } = await client.getFunctionExecution({
        workspaceId,
        executionId: functionExecutionId,
      });
      return execution;
    } catch (error) {
      if (!(error instanceof ConnectError && error.code === Code.NotFound)) {
        logger.warn(
          `Could not fetch logs for function execution '${functionExecutionId}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return undefined;
    }
  }

  async function fetchExecutionWithLogs(
    executionId: string,
    includeLogs: boolean,
  ): Promise<WorkflowExecutionDetailInfo> {
    const { execution } = await client.getWorkflowExecution({
      workspaceId,
      executionId,
    });

    if (!execution) {
      throw CLIError({
        code: "WORKFLOW_EXECUTION_NOT_FOUND",
        message: `Execution '${executionId}' not found.`,
      });
    }

    const result: WorkflowExecutionDetailInfo = toWorkflowExecutionInfo(execution);

    if (includeLogs && execution.jobExecutions.length > 0) {
      result.jobDetails = await Promise.all(
        execution.jobExecutions.map(async (job) => {
          const jobInfo = toWorkflowJobExecutionInfo(job);
          if (job.executionId) {
            const functionExecution = await fetchFunctionExecution(job.executionId);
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
      );
    }

    return result;
  }

  async function waitForCompletion(): Promise<WorkflowExecutionWaitInfo> {
    const interval = options.interval ?? 3000;
    const waitResult = await waitForWorkflowExecution({
      client,
      workspaceId,
      executionId: options.executionId,
      interval,
      timeout: options.timeout,
      until: options.until ?? "terminal",
    });
    const execution = await fetchExecutionWithLogs(options.executionId, options.logs ?? false);
    return {
      ...execution,
      statusClass: waitResult.statusClass,
      elapsedMs: waitResult.elapsedMs,
      attempts: waitResult.attempts,
      timedOut: waitResult.timedOut,
      lastError: waitResult.lastError,
    };
  }

  const execution = await fetchExecutionWithLogs(options.executionId, options.logs ?? false);

  return {
    execution,
    wait: waitForCompletion,
  };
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

export const executionsCommand = defineAppCommand({
  name: "executions",
  description: "List or get workflow executions.",
  args: z.strictObject({
    ...workspaceArgs,
    ...pagedLogArgs,
    "execution-id": arg(z.string().optional(), {
      positional: true,
      description: "Execution ID (if provided, shows details)",
    }),
    "workflow-name": arg(
      requestStringSchema(ListWorkflowExecutionsRequestSchema.field.workflowName).optional(),
      {
        alias: "n",
        description: "Filter by workflow name (list mode only)",
      },
    ),
    status: arg(z.string().optional(), {
      alias: "s",
      description: "Filter by status (list mode only)",
    }),
    ...waitArgs,
    logs: arg(z.boolean().default(false), {
      description: "Display job execution logs (detail mode only)",
    }),
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode || args.json;
    if (args.executionId) {
      const interval = parseDuration(args.interval);

      if (!jsonOutput) {
        logger.info(`Execution ID: ${args.executionId}`, { mode: "stream" });
      }

      if (args.wait) {
        const result = await waitForWorkflowExecutionById({
          executionId: args.executionId,
          workspaceId: args["workspace-id"],
          profile: args.profile,
          interval,
          timeout: parseDuration(args.timeout),
          until: args.until,
          showProgress: !jsonOutput,
          trackJobs: true,
        });

        if (args.logs && !jsonOutput) {
          const { execution } = await getWorkflowExecution({
            executionId: args.executionId,
            workspaceId: args["workspace-id"],
            profile: args.profile,
            logs: true,
          });
          printExecutionWithLogs(execution);
        } else if (args.logs) {
          const { execution } = await getWorkflowExecution({
            executionId: args.executionId,
            workspaceId: args["workspace-id"],
            profile: args.profile,
            logs: true,
          });
          const output: WorkflowWaitResult & Pick<WorkflowExecutionDetailInfo, "jobDetails"> = {
            ...result,
            jobDetails: execution.jobDetails,
          };
          logger.out(output);
        } else {
          logger.out(result);
        }

        const failure = getWorkflowWaitFailure(result, args.until);
        if (failure) {
          throw failure;
        }
        return;
      }

      const { execution } = await getWorkflowExecution({
        executionId: args.executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        interval,
        logs: args.logs,
      });

      if (args.logs && !jsonOutput) {
        printExecutionWithLogs(execution);
      } else {
        logger.out(execution);
      }
    } else {
      const listed = await fetchWithinLimit(args.limit, (limit) =>
        listWorkflowExecutions({
          workspaceId: args["workspace-id"],
          profile: args.profile,
          workflow:
            args["workflow-name"] === undefined ? undefined : { name: args["workflow-name"] },
          status: args.status,
          order: args.order,
          limit,
        }),
      );
      const executions = listed.items;
      logger.out(executions);
      await reportTruncation(listed, args.limit);
    }
  },
});
