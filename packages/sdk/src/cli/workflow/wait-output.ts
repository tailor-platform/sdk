import { type CliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { getWorkflowExecutionWith, printExecutionWithLogs } from "./executions";
import { getWorkflowWaitFailure, type WorkflowWaitResult } from "./waiter";
import type { WorkflowWaitUntil } from "./status";

interface WorkflowWaitOutputOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  logs: boolean;
  until: WorkflowWaitUntil;
}

/**
 * Print a started or resumed execution's wait result, then report a failed wait.
 * @param deps - Platform access
 * @param result - Result of waiting for the execution
 * @param options - Execution lookup and output options
 */
export async function printWorkflowWaitResult(
  deps: CliDeps,
  result: WorkflowWaitResult,
  options: WorkflowWaitOutputOptions,
): Promise<void> {
  if (options.logs) {
    const { execution } = await getWorkflowExecutionWith(deps, {
      executionId: options.executionId,
      workspaceId: options.workspaceId,
      profile: options.profile,
      logs: true,
    });
    if (logger.jsonMode) {
      logger.out({ ...result, jobDetails: execution.jobDetails });
    } else {
      printExecutionWithLogs(execution);
    }
  } else {
    logger.out(result);
  }
  const failure = getWorkflowWaitFailure(result, options.until);
  if (failure) throw failure;
}
