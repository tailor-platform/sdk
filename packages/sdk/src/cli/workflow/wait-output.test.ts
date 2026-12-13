import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { renderWorkflowWait } from "./wait-output";
import type { WorkflowJobExecutionInfo } from "./transform";
import type { WorkflowWaitProgressEvent, WorkflowWaitResult } from "./waiter";

function waitResult(overrides: Partial<WorkflowWaitResult>): WorkflowWaitResult {
  return {
    id: "execution-1",
    workflowName: "my-workflow",
    status: "SUCCESS",
    jobExecutions: 1,
    startedAt: null,
    finishedAt: null,
    statusClass: "success",
    elapsedMs: 1,
    attempts: 1,
    timedOut: false,
    lastError: null,
    ...overrides,
  };
}

const fetchJob: WorkflowJobExecutionInfo = {
  id: "job-execution-1",
  kind: { type: "jobFunction", name: "fetch" },
  position: null,
  status: "RUNNING",
  executionId: "function-execution-1",
  startedAt: null,
  finishedAt: null,
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 0, 1, 22, 5, 9) });
});

afterEach(() => {
  vi.useRealTimers();
});

function printed(output: string): string {
  return stripVTControlCharacters(output).replaceAll(`${new Date().toLocaleTimeString()} `, "");
}

function emitting(events: WorkflowWaitProgressEvent[], result: WorkflowWaitResult) {
  return async (onProgress: ((event: WorkflowWaitProgressEvent) => void) | undefined) => {
    for (const event of events) onProgress?.(event);
    return result;
  };
}

describe("renderWorkflowWait", () => {
  test("prints each status and active job change, then the outcome", async () => {
    using stderr = captureStderr();

    await renderWorkflowWait(
      emitting(
        [
          { type: "statusChanged", status: "RUNNING" },
          {
            type: "activeJobsChanged",
            status: "RUNNING",
            jobs: [
              fetchJob,
              { ...fetchJob, id: "job-execution-2", kind: { type: "jobFunction", name: "store" } },
            ],
          },
          { type: "polled" },
          { type: "pollFailed", error: "[unavailable] try again" },
          { type: "statusChanged", status: "SUCCESS" },
        ],
        waitResult({ status: "SUCCESS" }),
      ),
    );

    expect(printed(stderr.output)).toBe(
      [
        "  - Waiting for workflow to complete...",
        "  ℹ Status: RUNNING",
        "  - Waiting for workflow to complete...",
        "  ℹ Job | fetch, store: RUNNING",
        "  - Waiting for workflow to complete...",
        "  ℹ Status: SUCCESS",
        "  - Waiting for workflow to complete...",
        "  ✓ Completed: SUCCESS",
        "",
      ].join("\n"),
    );
  });

  test.each([
    {
      result: waitResult({ status: "FAILED", statusClass: "failure" }),
      line: "✖ Completed: FAILED",
    },
    {
      result: waitResult({ status: "PENDING_RESUME", statusClass: "suspended" }),
      line: "⚠ Completed: PENDING_RESUME",
    },
    {
      result: waitResult({ status: "RUNNING", statusClass: "suspended" }),
      line: "✓ Completed: RUNNING",
    },
    {
      result: waitResult({ status: "PENDING", statusClass: "transient", timedOut: true }),
      line: "✖ Workflow wait timed out.",
    },
  ])("ends with $line", async ({ result, line }) => {
    using stderr = captureStderr();

    await renderWorkflowWait(emitting([], result));

    expect(printed(stderr.output).trimEnd().split("\n").at(-1)).toBe(`  ${line}`);
  });

  test("prints nothing and passes no progress callback in JSON mode", async () => {
    using stderr = captureStderr();
    using _json = jsonMode();
    let received: unknown = "unset";

    await renderWorkflowWait(async (onProgress) => {
      received = onProgress;
      return waitResult({});
    });

    expect(received).toBeUndefined();
    expect(stderr.output).toBe("");
  });
});
