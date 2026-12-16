import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { type CliDeps } from "#/cli/platform/deps";
import { parseProtoEnumName } from "#/cli/platform/proto-enum";
import { logger, styles } from "#/cli/ui/logger";
import { spinner } from "#/cli/ui/spinner";
import {
  getWorkflowExecutionWith,
  printExecutionWarnings,
  printExecutionWithLogs,
} from "./executions";
import { isWorkflowExecutionFailureStatus, isWorkflowExecutionSuspendedStatus } from "./status";
import { workflowJobExecutionLabel } from "./transform";
import {
  getWorkflowWaitFailure,
  type WorkflowWaitProgressEvent,
  type WorkflowWaitResult,
} from "./waiter";
import type { WorkflowWaitUntil } from "./status";

const WAITING_TEXT = "Waiting for workflow to complete...";

/**
 * Format a time of day for a wait's progress line.
 * @param date - The time to format
 * @returns The time as 24-hour `HH:MM:SS`
 */
export function formatTime(date: Date): string {
  return date.toLocaleTimeString("en-US", { hour12: false });
}

function colorizeStatus(status: string): string {
  switch (parseProtoEnumName(WorkflowExecution_Status, status)) {
    case WorkflowExecution_Status.PENDING:
    case WorkflowExecution_Status.UNSPECIFIED:
      return styles.dim(status);
    case WorkflowExecution_Status.PENDING_RESUME:
    case WorkflowExecution_Status.PENDING_RETRY:
    case WorkflowExecution_Status.WAITING:
    case WorkflowExecution_Status.CANCELING:
      return styles.warning(status);
    case WorkflowExecution_Status.RUNNING:
      return styles.info(status);
    case WorkflowExecution_Status.SUCCESS:
      return styles.success(status);
    case WorkflowExecution_Status.FAILED:
    case WorkflowExecution_Status.CANCELED:
      return styles.error(status);
    default:
      return status;
  }
}

/** Where a workflow wait ended, as {@link WorkflowWaitRenderer.complete} prints it. */
type WorkflowWaitOutcome = Pick<WorkflowWaitResult, "status" | "timedOut">;

/** The terminal rendering of one workflow wait. */
export interface WorkflowWaitRenderer {
  /** Renders a progress event of the wait. */
  onProgress: (event: WorkflowWaitProgressEvent) => void;
  /** Prints the line for where the wait ended, ending the spinner. */
  complete: (outcome: WorkflowWaitOutcome) => void;
  /** Ends the spinner without a line. */
  stop: () => void;
}

/**
 * Start rendering a workflow wait at the terminal: a spinner, a line per status or active job
 * change, and the outcome.
 * @returns The renderer, whose spinner is running
 */
export function startWorkflowWaitRenderer(): WorkflowWaitRenderer {
  const sp = spinner({ indent: 2 }).start(WAITING_TEXT);
  const printLine = (line: string): void => {
    sp.stop();
    logger.info(line, { mode: "stream", indent: 2 });
    sp.start(WAITING_TEXT);
  };
  return {
    onProgress: (event) => {
      switch (event.type) {
        case "statusChanged":
          printLine(`Status: ${colorizeStatus(event.status)}`);
          break;
        case "activeJobsChanged":
          printLine(
            `Job | ${event.jobs.map(workflowJobExecutionLabel).join(", ")}: ${colorizeStatus(event.status)}`,
          );
          break;
        case "polled":
          sp.text = `${WAITING_TEXT} (${formatTime(new Date())})`;
          break;
        case "pollFailed":
          sp.text = `Retrying workflow status poll... (${formatTime(new Date())})`;
          break;
        default:
          event satisfies never;
      }
    },
    complete: ({ status, timedOut }) => {
      if (timedOut) {
        sp.fail("Workflow wait timed out.");
        return;
      }
      const line = `Completed: ${colorizeStatus(status)}`;
      const value = parseProtoEnumName(WorkflowExecution_Status, status);
      if (value === undefined || value === WorkflowExecution_Status.SUCCESS) sp.succeed(line);
      else if (isWorkflowExecutionFailureStatus(value)) sp.fail(line);
      else if (isWorkflowExecutionSuspendedStatus(value)) sp.warn(line);
      else sp.succeed(line);
    },
    stop: () => {
      sp.stop();
    },
  };
}

/**
 * Run a workflow wait, rendering its progress and outcome at the terminal unless the output is JSON.
 * @param run - Starts the wait with the progress callback to pass it
 * @returns What the wait returned
 */
export async function renderWorkflowWait(
  run: (
    onProgress: ((event: WorkflowWaitProgressEvent) => void) | undefined,
  ) => Promise<WorkflowWaitResult>,
): Promise<WorkflowWaitResult> {
  if (logger.jsonMode) return await run(undefined);
  return await renderingWorkflowWait(run);
}

async function renderingWorkflowWait(
  run: (onProgress: (event: WorkflowWaitProgressEvent) => void) => Promise<WorkflowWaitResult>,
): Promise<WorkflowWaitResult> {
  const renderer = startWorkflowWaitRenderer();
  try {
    const result = await run(renderer.onProgress);
    renderer.complete(result);
    return result;
  } finally {
    renderer.stop();
  }
}

/** The options of a programmatic wait that decide what it prints and reports. */
type WorkflowWaitProgressOptions = {
  showProgress?: boolean | undefined;
  onProgress?: ((event: WorkflowWaitProgressEvent) => void) | undefined;
};

/**
 * Run a programmatic workflow wait, passing each progress event to `onProgress`, and rendering the
 * wait at the terminal, also in JSON mode, when `showProgress` asks for it.
 * @param options - Whether to render the wait, and the caller's progress callback
 * @param run - Starts the wait with the progress callback to pass it
 * @returns What the wait returned
 */
export async function renderWorkflowWaitOnRequest(
  options: WorkflowWaitProgressOptions,
  run: (
    onProgress: ((event: WorkflowWaitProgressEvent) => void) | undefined,
  ) => Promise<WorkflowWaitResult>,
): Promise<WorkflowWaitResult> {
  const { showProgress, onProgress } = options;
  if (!showProgress) return await run(onProgress);
  return await renderingWorkflowWait((render) =>
    run(
      onProgress
        ? (event) => {
            render(event);
            return onProgress(event);
          }
        : render,
    ),
  );
}

interface WorkflowWaitOutputOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  logs: boolean;
  until: WorkflowWaitUntil;
}

/**
 * Print a workflow execution's wait result, then report a failed wait.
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
    printExecutionWarnings(execution);
    if (logger.jsonMode) {
      logger.out({ ...result, jobDetails: execution.jobDetails, warnings: execution.warnings });
    } else {
      printExecutionWithLogs(execution);
    }
  } else {
    logger.out(result);
  }
  const failure = getWorkflowWaitFailure(result, options.until);
  if (failure) throw failure;
}
