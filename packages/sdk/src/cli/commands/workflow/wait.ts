import { arg } from "@politty/zod";
import { z } from "zod";
import { parseDuration, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { workflowWaitControlArgs } from "#/cli/workflow/args";
import {
  type getWorkflowExecution,
  getWorkflowExecutionWith,
  printExecutionWarnings,
  printExecutionWithLogs,
} from "#/cli/workflow/executions";
import { renderWorkflowWait, renderWorkflowWaitOnRequest } from "#/cli/workflow/wait-output";
import {
  getWorkflowWaitFailure,
  waitForWorkflowExecutionById,
  type WaitWorkflowExecutionOptions,
  type WorkflowWaitResult,
} from "#/cli/workflow/waiter";
import type { CLIWarning } from "#/cli/errors/warnings";

export interface WorkflowWaitOutput extends WorkflowWaitResult {
  jobDetails?:
    | Awaited<ReturnType<typeof getWorkflowExecution>>["execution"]["jobDetails"]
    | undefined;
  /** Why the logs of some job executions could not be read. */
  warnings?: CLIWarning[] | undefined;
}

/**
 * Wait for an existing workflow execution by ID. It prints no progress unless the deprecated
 * `showProgress` asks: pass `onProgress` to follow the wait. Aborting `signal` stops waiting; it does
 * not cancel the execution.
 * @param options - Workflow wait options
 * @returns Workflow wait result
 */
export async function waitWorkflowExecution(
  options: WaitWorkflowExecutionOptions,
): Promise<WorkflowWaitResult> {
  return await waitWorkflowExecutionWith(defaultCliDeps, options);
}

/**
 * {@link waitWorkflowExecution} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workflow wait options
 * @returns Workflow wait result
 */
export async function waitWorkflowExecutionWith(
  deps: CliDeps,
  options: WaitWorkflowExecutionOptions,
): Promise<WorkflowWaitResult> {
  return await renderWorkflowWaitOnRequest(options, (onProgress) =>
    waitForWorkflowExecutionById(deps, {
      ...options,
      trackJobs: options.trackJobs ?? true,
      onProgress,
    }),
  );
}

/**
 * Attach workflow job logs to a wait result when requested.
 * @param deps - Platform access
 * @param result - Workflow wait result
 * @param options - Workflow wait options
 * @returns Workflow wait result with optional job details
 */
async function addWorkflowLogsToWaitResult(
  deps: CliDeps,
  result: WorkflowWaitResult,
  options: WaitWorkflowExecutionOptions,
): Promise<WorkflowWaitOutput> {
  const { execution } = await getWorkflowExecutionWith(deps, {
    executionId: options.executionId,
    workspaceId: options.workspaceId,
    profile: options.profile,
    logs: true,
  });
  printExecutionWarnings(execution);

  return {
    ...result,
    jobDetails: execution.jobDetails,
    warnings: execution.warnings,
  };
}

export const waitCommand = defineAppCommand({
  name: "wait",
  description: "Wait for a workflow execution.",
  examples: [
    {
      cmd: "execution-id --until success --timeout 10m --json",
      desc: "Wait for workflow success",
    },
    {
      cmd: "execution-id --until suspended --timeout 6m --logs --json",
      desc: "Wait for a workflow wait point",
    },
    {
      cmd: "execution-id --until terminal",
      desc: "Wait until the workflow succeeds, fails, is canceled, or a job reaches a wait point",
    },
  ],
  args: z.strictObject({
    ...workspaceArgs,
    "execution-id": arg(z.string(), {
      positional: true,
      description: "Execution ID",
    }),
    ...workflowWaitControlArgs,
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const deps = cliDeps(args);
    const result = await renderWorkflowWait((onProgress) =>
      waitWorkflowExecutionWith(deps, {
        executionId: args.executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        interval: parseDuration(args.interval),
        timeout: parseDuration(args.timeout),
        until: args.until,
        onProgress,
      }),
    );

    const output: WorkflowWaitOutput = args.logs
      ? await addWorkflowLogsToWaitResult(deps, result, {
          executionId: args.executionId,
          workspaceId: args["workspace-id"],
          profile: args.profile,
        })
      : result;

    if (!jsonOutput && output.jobDetails) {
      printExecutionWithLogs({
        id: output.id,
        workflowName: output.workflowName,
        status: output.status,
        jobExecutions: output.jobExecutions,
        startedAt: output.startedAt,
        finishedAt: output.finishedAt,
        jobDetails: output.jobDetails,
      });
    } else {
      logger.out(output);
    }

    const failure = getWorkflowWaitFailure(result, args.until);
    if (failure) {
      throw failure;
    }
  },
});
