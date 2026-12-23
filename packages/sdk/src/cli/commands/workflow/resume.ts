import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { parseDuration, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { waitArgs } from "#/cli/workflow/args";
import { waitForExecution, type WaitOptions } from "#/cli/workflow/start";
import {
  printWorkflowWaitResult,
  renderWorkflowWait,
  renderWorkflowWaitOnRequest,
} from "#/cli/workflow/wait-output";
import { type WorkflowWaitResult } from "#/cli/workflow/waiter";

export interface ResumeWorkflowOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  interval?: number | undefined;
  /**
   * Stops the call before it resumes the execution, rejecting with the signal's reason; once the
   * resume is sent, the call finishes. The returned `wait()` takes its own.
   */
  signal?: AbortSignal | undefined;
}

export interface ResumeWorkflowResultWithWait {
  executionId: string;
  wait: (options?: WaitOptions) => Promise<WorkflowWaitResult>;
}

/**
 * Resume a suspended workflow execution and return a handle to wait for completion.
 * @param options - Resume options
 * @returns Resume result with wait helper
 */
export async function resumeWorkflow(
  options: ResumeWorkflowOptions,
): Promise<ResumeWorkflowResultWithWait> {
  return await resumeWorkflowWith(defaultCliDeps, options);
}

/**
 * {@link resumeWorkflow} with the given Platform access.
 * @param deps - Platform access
 * @param options - Resume options
 * @returns Resume result with wait helper
 */
export async function resumeWorkflowWith(
  deps: CliDeps,
  options: ResumeWorkflowOptions,
): Promise<ResumeWorkflowResultWithWait> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });

    try {
      const { executionId } = await client.resumeWorkflowExecution({
        workspaceId,
        executionId: options.executionId,
      });

      return {
        executionId,
        wait: (waitOptions?: WaitOptions) =>
          renderWorkflowWaitOnRequest(waitOptions ?? {}, (onProgress) =>
            waitForExecution({
              client,
              workspaceId,
              executionId,
              interval: options.interval ?? 3000,
              timeout: waitOptions?.timeout,
              until: waitOptions?.until,
              signal: waitOptions?.signal,
              onProgress,
            }),
          ),
      };
    } catch (error) {
      if (error instanceof ConnectError) {
        if (error.code === Code.NotFound) {
          throw CLIError({
            code: "WORKFLOW_EXECUTION_NOT_FOUND",
            message: `Execution '${options.executionId}' not found.`,
            cause: error,
          });
        }
        if (error.code === Code.FailedPrecondition) {
          throw CLIError({
            code: "WORKFLOW_EXECUTION_NOT_RESUMABLE",
            message: `Execution '${options.executionId}' is not in a resumable state.`,
            cause: error,
          });
        }
      }
      throw error;
    }
  });
}

export const resumeCommand = defineAppCommand({
  name: "resume",
  description: "Resume a failed or pending workflow execution.",
  args: z.strictObject({
    ...workspaceArgs,
    "execution-id": arg(z.string(), {
      positional: true,
      description: "Failed execution ID",
    }),
    ...waitArgs,
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const deps = cliDeps(args);
    const { executionId, wait } = await resumeWorkflowWith(deps, {
      executionId: args.executionId,
      workspaceId: args["workspace-id"],
      profile: args.profile,
      interval: parseDuration(args.interval),
    });

    if (!jsonOutput) {
      logger.info(`Execution ID: ${executionId}`, { mode: "stream" });
    }

    if (args.wait) {
      const result = await renderWorkflowWait((onProgress) =>
        wait({ timeout: parseDuration(args.timeout), until: args.until, onProgress }),
      );
      await printWorkflowWaitResult(deps, result, {
        executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        logs: args.logs,
        until: args.until,
      });
    } else {
      logger.out({ executionId });
    }
  },
});
