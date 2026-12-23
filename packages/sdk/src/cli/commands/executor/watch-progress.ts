import { colorizeFunctionExecutionStatus } from "#/cli/function/function-execution";
import { logger } from "#/cli/ui/logger";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import { spinner } from "#/cli/ui/spinner";
import { printExecutionWarnings } from "#/cli/workflow/executions";
import {
  formatTime,
  startWorkflowWaitRenderer,
  type WorkflowWaitRenderer,
} from "#/cli/workflow/wait-output";
import { colorizeExecutorJobStatus } from "./status";
import type { CLIWarning } from "#/cli/errors/warnings";
import type { ExecutorJobWatchProgressEvent } from "./watch-events";

type WatchPhase = "job" | "workflow" | "function" | "done";

/** The parts of a watch's result the renderer reads. */
type ExecutorJobWatchOutcome = {
  timedOut: boolean;
  workflowStatus?: string | undefined;
  functionStatus?: string | undefined;
  warnings?: CLIWarning[] | undefined;
};

/**
 * Run an executor job watch, rendering its progress and outcome at the terminal unless the output
 * is JSON, and print its warnings.
 * @param run - Starts the watch with the progress callback to pass it
 * @returns What the watch returned
 */
export async function renderExecutorJobWatch<Result extends ExecutorJobWatchOutcome>(
  run: (
    onProgress: ((event: ExecutorJobWatchProgressEvent) => void) | undefined,
  ) => Promise<Result>,
): Promise<Result> {
  if (logger.jsonMode) {
    const result = await run(undefined);
    printExecutionWarnings(result);
    return result;
  }
  return await renderingExecutorJobWatch(run);
}

async function renderingExecutorJobWatch<Result extends ExecutorJobWatchOutcome>(
  run: (onProgress: (event: ExecutorJobWatchProgressEvent) => void) => Promise<Result>,
): Promise<Result> {
  const sp = spinner().start("Waiting for executor job to complete...");
  let phase: WatchPhase = "job";
  let workflow: WorkflowWaitRenderer | undefined;

  const onProgress = (event: ExecutorJobWatchProgressEvent): void => {
    switch (event.type) {
      case "polled":
        sp.text =
          event.target === "job"
            ? `Waiting for executor job... (${formatTime(new Date())})`
            : `Waiting for function execution... (${formatTime(new Date())})`;
        break;
      case "pollFailed":
        sp.text = `Retrying ${event.target === "job" ? "executor job" : "function execution"} poll... (${formatTime(new Date())})`;
        break;
      case "jobCompleted": {
        const line = `Executor job completed: ${colorizeExecutorJobStatus(event.job.status)}`;
        if (event.job.status === "SUCCESS") sp.succeed(line);
        else sp.fail(line);
        phase = "done";
        break;
      }
      case "downstreamStarted":
        phase = event.target;
        if (event.target === "workflow") workflow = startWorkflowWaitRenderer();
        else sp.start(`Waiting for function execution ${event.executionId}...`);
        break;
      case "workflow":
        workflow?.render(event.event);
        break;
      default:
        event satisfies never;
    }
  };

  try {
    const result = await run(onProgress);
    completePhase(phase, result, { sp, workflow });
    workflow?.stop();
    sp.stop();
    printExecutionWarnings(result);
    return result;
  } finally {
    workflow?.stop();
    sp.stop();
  }
}

/** The options of a programmatic watch that decide what it prints and reports. */
type ExecutorJobWatchProgressOptions = {
  showProgress?: boolean | undefined;
  onProgress?: ((event: ExecutorJobWatchProgressEvent) => void) | undefined;
};

/**
 * Run a programmatic executor job watch, passing each progress event to `onProgress`, and rendering
 * the watch at the terminal, also in JSON mode, when `showProgress` asks for it.
 * @param options - Whether to render the watch, and the caller's progress callback
 * @param run - Starts the watch with the progress callback to pass it
 * @returns What the watch returned
 */
export async function renderExecutorJobWatchOnRequest<Result extends ExecutorJobWatchOutcome>(
  options: ExecutorJobWatchProgressOptions,
  run: (
    onProgress: ((event: ExecutorJobWatchProgressEvent) => void) | undefined,
  ) => Promise<Result>,
): Promise<Result> {
  if (!options.showProgress) return await run(options.onProgress);
  const onProgress = guardProgressListener(options.onProgress);
  return await renderingExecutorJobWatch((render) =>
    run((event) => {
      render(event);
      onProgress(event);
    }),
  );
}

type PhaseRenderers = {
  sp: ReturnType<typeof spinner>;
  workflow: WorkflowWaitRenderer | undefined;
};

function completePhase(
  phase: WatchPhase,
  result: ExecutorJobWatchOutcome,
  renderers: PhaseRenderers,
): void {
  const { sp, workflow } = renderers;
  switch (phase) {
    case "job":
      if (result.timedOut) sp.fail("Executor job wait timed out.");
      return;
    case "workflow":
      if (result.workflowStatus !== undefined) {
        workflow?.complete({ status: result.workflowStatus, timedOut: result.timedOut });
      }
      return;
    case "function":
      if (result.timedOut) {
        sp.fail("Function execution wait timed out.");
      } else if (result.functionStatus !== undefined) {
        const line = `Function execution completed: ${colorizeFunctionExecutionStatus(result.functionStatus)}`;
        if (result.functionStatus === "SUCCESS") sp.succeed(line);
        else sp.fail(line);
      }
      return;
    case "done":
      return;
    default:
      phase satisfies never;
  }
}
