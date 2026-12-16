import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { ttyStreams } from "#/cli/test-helpers/tty-streams";
import { renderExecutorJobWatch } from "./watch-progress";
import type { CLIWarning } from "#/cli/errors/warnings";
import type { WatchExecutorJobResult } from "./jobs";
import type { ExecutorJobInfo } from "./transform";
import type { ExecutorJobWatchProgressEvent } from "./watch-events";

const succeededJob: ExecutorJobInfo = {
  id: "job-1",
  executorName: "my-executor",
  status: "SUCCESS",
  scheduledAt: "N/A",
  createdAt: "N/A",
  updatedAt: "N/A",
};

function notTracked(target: "function" | "workflow", message: string): CLIWarning {
  return {
    type: "downstreamExecutionNotTracked",
    message,
    context: {
      executor: "my-executor",
      jobId: "job-1",
      target,
      executionId: "downstream-1",
      error: { code: "RPC_INTERNAL", message: "[internal] boom" },
    },
  };
}

function watchResult(overrides: Partial<WatchExecutorJobResult>): WatchExecutorJobResult {
  return {
    job: succeededJob,
    targetType: "WEBHOOK",
    elapsedMs: 1,
    attempts: 1,
    timedOut: false,
    lastError: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 0, 1, 22, 5, 9) });
});

afterEach(() => {
  vi.useRealTimers();
});

function printed(output: string): string {
  return stripVTControlCharacters(output).replaceAll(`${new Date().toLocaleTimeString()} `, "");
}

function emitting(events: ExecutorJobWatchProgressEvent[], result: WatchExecutorJobResult) {
  return async (onProgress: ((event: ExecutorJobWatchProgressEvent) => void) | undefined) => {
    for (const event of events) onProgress?.(event);
    return result;
  };
}

const jobCompleted: ExecutorJobWatchProgressEvent = { type: "jobCompleted", job: succeededJob };

describe("renderExecutorJobWatch", () => {
  test("prints the job's outcome, then the downstream workflow's progress and outcome", async () => {
    using stderr = captureStderr();

    await renderExecutorJobWatch(
      emitting(
        [
          { type: "polled", target: "job" },
          jobCompleted,
          { type: "downstreamStarted", target: "workflow", executionId: "workflow-execution-1" },
          {
            type: "workflow",
            executionId: "workflow-execution-1",
            event: { type: "statusChanged", status: "RUNNING" },
          },
        ],
        watchResult({
          targetType: "WORKFLOW",
          workflowExecutionId: "workflow-execution-1",
          workflowStatus: "PENDING_RESUME",
        }),
      ),
    );

    expect(printed(stderr.output)).toBe(
      [
        "- Waiting for executor job to complete...",
        "✓ Executor job completed: SUCCESS",
        "  - Waiting for workflow to complete...",
        "  ℹ Status: RUNNING",
        "  - Waiting for workflow to complete...",
        "  ⚠ Completed: PENDING_RESUME",
        "",
      ].join("\n"),
    );
  });

  test.each([
    { functionStatus: "FAILED", line: "✖ Function execution completed: FAILED" },
    { functionStatus: "SUCCESS", line: "✓ Function execution completed: SUCCESS" },
  ])(
    "prints the job's and the downstream function's outcomes ($functionStatus)",
    async ({ functionStatus, line }) => {
      using stderr = captureStderr();

      await renderExecutorJobWatch(
        emitting(
          [
            { ...jobCompleted, job: { ...succeededJob, status: "FAILED" } },
            { type: "downstreamStarted", target: "function", executionId: "function-execution-1" },
            { type: "pollFailed", target: "function", error: "[unavailable] try again" },
            { type: "polled", target: "function" },
          ],
          watchResult({
            job: { ...succeededJob, status: "FAILED" },
            targetType: "JOB_FUNCTION",
            functionExecutionId: "function-execution-1",
            functionStatus,
          }),
        ),
      );

      expect(printed(stderr.output)).toBe(
        [
          "- Waiting for executor job to complete...",
          "✖ Executor job completed: FAILED",
          "- Waiting for function execution function-execution-1...",
          line,
          "",
        ].join("\n"),
      );
    },
  );

  test.each([
    {
      name: "the job wait",
      result: watchResult({ timedOut: true }),
      line: "✖ Executor job wait timed out.",
    },
    {
      name: "the function wait",
      result: watchResult({ timedOut: true, functionExecutionId: "function-execution-1" }),
      events: [
        jobCompleted,
        { type: "downstreamStarted", target: "function", executionId: "function-execution-1" },
      ] satisfies ExecutorJobWatchProgressEvent[],
      line: "✖ Function execution wait timed out.",
    },
    {
      name: "the workflow wait",
      result: watchResult({
        timedOut: true,
        workflowExecutionId: "workflow-execution-1",
        workflowStatus: "RUNNING",
      }),
      events: [
        jobCompleted,
        { type: "downstreamStarted", target: "workflow", executionId: "workflow-execution-1" },
      ] satisfies ExecutorJobWatchProgressEvent[],
      line: "  ✖ Workflow wait timed out.",
    },
  ])("ends with the timeout of $name", async ({ result, events, line }) => {
    using stderr = captureStderr();

    await renderExecutorJobWatch(emitting(events ?? [], result));

    expect(printed(stderr.output).trimEnd().split("\n").at(-1)).toBe(line);
  });

  test("prints no workflow timeout when the workflow wait never started", async () => {
    using stderr = captureStderr();

    await renderExecutorJobWatch(
      emitting(
        [jobCompleted],
        watchResult({ timedOut: true, workflowExecutionId: "workflow-execution-1" }),
      ),
    );

    expect(printed(stderr.output)).not.toContain("timed out");
  });

  test.each([false, true])("prints each warning, also in JSON mode (%s)", async (json) => {
    using stderr = captureStderr();
    using _json = jsonMode(json);

    await renderExecutorJobWatch(
      emitting(
        json
          ? []
          : [jobCompleted, { type: "downstreamStarted", target: "function", executionId: "f" }],
        watchResult({
          functionExecutionId: "f",
          warnings: [notTracked("function", "Could not track function execution: [internal] boom")],
        }),
      ),
    );

    expect(printed(stderr.output)).toContain("Could not track function execution: [internal] boom");
    expect(printed(stderr.output).includes("Waiting for executor job")).toBe(!json);
    expect(printed(stderr.output)).not.toContain("Function execution completed");
  });

  test.each([
    {
      target: "function" as const,
      waiting: "Waiting for function execution",
      outcome: { functionExecutionId: "downstream-1" },
    },
    {
      target: "workflow" as const,
      waiting: "Waiting for workflow to complete",
      outcome: { targetType: "WORKFLOW", workflowExecutionId: "downstream-1" },
    },
  ])(
    "clears the $target spinner at a terminal before printing a warning",
    async ({ target, waiting, outcome }) => {
      using stderr = captureStderr();
      using _json = jsonMode(false);
      using _tty = ttyStreams({ stderr: true });
      const warning = `Could not track ${target} execution: [internal] boom`;

      await renderExecutorJobWatch(
        emitting(
          [jobCompleted, { type: "downstreamStarted", target, executionId: "downstream-1" }],
          watchResult({ ...outcome, warnings: [notTracked(target, warning)] }),
        ),
      );

      const warningAt = stderr.output.indexOf(warning);
      const lastFrameAt = stderr.output.lastIndexOf(waiting, warningAt);
      expect(lastFrameAt).toBeGreaterThan(-1);
      expect(stderr.output.slice(lastFrameAt, warningAt)).toContain("\r\x1B[2K");
      expect(stderr.output.slice(warningAt)).not.toContain(waiting);
    },
  );
});
