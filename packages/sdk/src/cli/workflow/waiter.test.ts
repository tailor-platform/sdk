import { setTimeout as delay } from "node:timers/promises";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { logger } from "#/cli/ui/logger";
import {
  getWorkflowWaitFailure,
  waitForWorkflowExecution,
  type WorkflowWaitOptions,
  type WorkflowWaitProgressEvent,
  type WorkflowWaitResult,
} from "./waiter";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { WorkflowExecutionSchema } from "@tailor-platform/tailor-proto/workflow_resource_pb";

function workflowExecution(
  status: WorkflowExecution_Status,
  jobStatuses: WorkflowJobExecution_Status[] = [],
): MessageInitShape<typeof WorkflowExecutionSchema> {
  return {
    id: "execution-1",
    workflowName: "my-workflow",
    status,
    jobExecutions: jobStatuses.map((jobStatus, index) => ({
      id: `job-${index + 1}`,
      kind: { case: "jobFunction" as const, value: { name: `job-${index + 1}` } },
      status: jobStatus,
      executionId: `function-${index + 1}`,
    })),
  };
}

function recordProgress() {
  const events: WorkflowWaitProgressEvent[] = [];
  return {
    onProgress: (event: WorkflowWaitProgressEvent) => {
      events.push(event);
    },
    ofType: <T extends WorkflowWaitProgressEvent["type"]>(type: T) =>
      events.filter(
        (event): event is Extract<WorkflowWaitProgressEvent, { type: T }> => event.type === type,
      ),
  };
}

function wait(
  client: WorkflowWaitOptions["client"],
  overrides: Partial<Parameters<typeof waitForWorkflowExecution>[0]> = {},
) {
  return waitForWorkflowExecution({
    client,
    workspaceId: "workspace-1",
    executionId: "execution-1",
    interval: 1,
    until: "success",
    ...overrides,
  });
}

describe("waitForWorkflowExecution", () => {
  test.each([
    ["terminal", undefined],
    ["suspended", "WORKFLOW_EXECUTION_NOT_SUSPENDED"],
  ] as const)(
    "with --until %s, keeps waiting through retry, pending, and started-job states until success, reporting each status once",
    async (until, failureCode) => {
      const client = mockOperatorClient({ getWorkflowExecution: {} });
      client.getWorkflowExecution
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.UNSPECIFIED),
        })
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.PENDING_RETRY),
        })
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.PENDING_RETRY),
        })
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.RUNNING, [
            WorkflowJobExecution_Status.SUSPEND,
            WorkflowJobExecution_Status.RUNNING,
          ]),
        })
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.PENDING_RESUME, [
            WorkflowJobExecution_Status.SUSPEND,
            WorkflowJobExecution_Status.SUCCESS,
          ]),
        })
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.SUCCESS),
        });

      const progress = recordProgress();

      const result = await wait(client, { until, onProgress: progress.onProgress });

      expect(progress.ofType("statusChanged").map((event) => event.status)).toEqual([
        "UNSPECIFIED",
        "PENDING_RETRY",
        "RUNNING",
        "PENDING_RESUME",
        "SUCCESS",
      ]);
      expect(progress.ofType("polled")).toHaveLength(6);
      expect(result).toMatchObject({
        id: "execution-1",
        status: "SUCCESS",
        statusClass: "success",
        attempts: 6,
        timedOut: false,
        lastError: null,
      } satisfies Partial<WorkflowWaitResult>);
      expect(getWorkflowWaitFailure(result, until)?.code).toBe(failureCode);
    },
  );

  const startedJobRunning = [
    WorkflowJobExecution_Status.SUSPEND,
    WorkflowJobExecution_Status.RUNNING,
  ];
  const parallelJobWaiting = [
    WorkflowJobExecution_Status.SUSPEND,
    WorkflowJobExecution_Status.SUSPEND,
    WorkflowJobExecution_Status.WAITING,
    WorkflowJobExecution_Status.RUNNING,
  ];

  test.each([
    {
      until: "suspended",
      job: "a started job",
      firstPoll: startedJobRunning,
      status: "WAITING",
      attempts: 2,
    },
    {
      until: "terminal",
      job: "a started job",
      firstPoll: startedJobRunning,
      status: "WAITING",
      attempts: 2,
    },
    {
      until: "suspended",
      job: "one of two parallel jobs",
      firstPoll: parallelJobWaiting,
      status: "RUNNING",
      attempts: 1,
    },
    {
      until: "terminal",
      job: "one of two parallel jobs",
      firstPoll: parallelJobWaiting,
      status: "RUNNING",
      attempts: 1,
    },
  ] as const)(
    "with --until $until, stops at $status when $job reaches a wait point",
    async ({ until, firstPoll, status, attempts }) => {
      const client = mockOperatorClient({ getWorkflowExecution: {} });
      client.getWorkflowExecution
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.RUNNING, [...firstPoll]),
        })
        .mockResolvedValueOnce({
          execution: workflowExecution(WorkflowExecution_Status.WAITING, [
            WorkflowJobExecution_Status.SUSPEND,
            WorkflowJobExecution_Status.SUSPEND,
            WorkflowJobExecution_Status.WAITING,
          ]),
        });

      const result = await wait(client, { until });

      expect(result).toMatchObject({
        status,
        statusClass: "suspended",
        attempts,
        timedOut: false,
      } satisfies Partial<WorkflowWaitResult>);
      expect(getWorkflowWaitFailure(result, until)).toBeUndefined();
    },
  );

  test("reports a change of the active jobs, with each job execution", async () => {
    const progress = recordProgress();
    const client = mockOperatorClient({
      getWorkflowExecution: {
        execution: workflowExecution(WorkflowExecution_Status.RUNNING, [
          WorkflowJobExecution_Status.SUCCESS,
          WorkflowJobExecution_Status.WAITING,
        ]),
      },
    });

    await wait(client, { until: "suspended", trackJobs: true, onProgress: progress.onProgress });

    expect(progress.ofType("activeJobsChanged")).toEqual([
      {
        type: "activeJobsChanged",
        status: "RUNNING",
        jobs: [expect.objectContaining({ id: "job-2", status: "WAITING" })],
      },
    ]);
  });

  test("reports a new execution of a job function that is already active, and an unchanged set once", async () => {
    const progress = recordProgress();
    const fetchJob = (id: string, status: WorkflowJobExecution_Status) => ({
      id,
      status,
      kind: { case: "jobFunction" as const, value: { name: "fetch" } },
    });
    const running = (
      jobExecutions: ReturnType<typeof fetchJob>[],
    ): MessageInitShape<typeof WorkflowExecutionSchema> => ({
      id: "execution-1",
      workflowName: "my-workflow",
      status: WorkflowExecution_Status.RUNNING,
      jobExecutions,
    });
    const client = mockOperatorClient({ getWorkflowExecution: {} });
    client.getWorkflowExecution
      .mockResolvedValueOnce({
        execution: running([fetchJob("job-1", WorkflowJobExecution_Status.RUNNING)]),
      })
      .mockResolvedValueOnce({
        execution: running([fetchJob("job-1", WorkflowJobExecution_Status.RUNNING)]),
      })
      .mockResolvedValueOnce({
        execution: running([
          fetchJob("job-1", WorkflowJobExecution_Status.SUCCESS),
          fetchJob("job-2", WorkflowJobExecution_Status.WAITING),
        ]),
      });

    await wait(client, { until: "suspended", trackJobs: true, onProgress: progress.onProgress });

    expect(
      progress.ofType("activeJobsChanged").map((event) => event.jobs.map((job) => job.id)),
    ).toEqual([["job-1"], ["job-2"]]);
  });

  const canceled = {
    code: "WORKFLOW_EXECUTION_CANCELED",
    message: "Workflow execution 'execution-1' was canceled.",
  };
  const failed = {
    code: "WORKFLOW_EXECUTION_FAILED",
    message: "Workflow execution 'execution-1' failed.",
  };
  const jobWaiting = [WorkflowJobExecution_Status.SUSPEND, WorkflowJobExecution_Status.WAITING];

  test.each([
    {
      status: "CANCELED",
      until: "terminal",
      jobs: "a canceled job",
      jobStatuses: [WorkflowJobExecution_Status.CANCELED],
      failure: canceled,
    },
    {
      status: "CANCELED",
      until: "suspended",
      jobs: "a job left waiting",
      jobStatuses: jobWaiting,
      failure: canceled,
    },
    {
      status: "FAILED",
      until: "suspended",
      jobs: "a job left waiting",
      jobStatuses: jobWaiting,
      failure: failed,
    },
  ] as const)(
    "with --until $until, stops at a $status execution with $jobs as a failure",
    async ({ status, until, jobStatuses, failure }) => {
      const client = mockOperatorClient({
        getWorkflowExecution: {
          execution: workflowExecution(WorkflowExecution_Status[status], [...jobStatuses]),
        },
      });

      const result = await wait(client, { until });

      expect(result).toMatchObject({
        status,
        statusClass: "failure",
        attempts: 1,
        timedOut: false,
      } satisfies Partial<WorkflowWaitResult>);
      expect(getWorkflowWaitFailure(result, until)).toMatchObject({
        ...failure,
        context: { executionId: "execution-1", status },
      });
    },
  );

  const unavailable = new ConnectError("temporarily unavailable", Code.Unavailable);

  test.each([
    {
      thrower: "a poll",
      failsPoll: true,
      expected: {
        failures: ["[unavailable] temporarily unavailable"],
        outcome: { status: "SUCCESS", attempts: 2, lastError: null },
        warnings: [],
      },
    },
    {
      thrower: "onProgress",
      failsPoll: false,
      expected: {
        failures: [],
        outcome: { status: "SUCCESS", attempts: 1, lastError: null },
        warnings: [
          expect.stringMatching(
            /^A progress listener failed: \[unavailable\] temporarily unavailable/,
          ),
        ],
      },
    },
  ])("retries a retryable error only when $thrower throws it", async ({ failsPoll, expected }) => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = mockOperatorClient({
      getWorkflowExecution: { execution: workflowExecution(WorkflowExecution_Status.SUCCESS) },
    });
    if (failsPoll) client.getWorkflowExecution.mockRejectedValueOnce(unavailable);
    const progress = recordProgress();

    const outcome = await wait(client, {
      onProgress: (event) => {
        progress.onProgress(event);
        if (!failsPoll && event.type === "statusChanged") throw unavailable;
      },
    }).then(
      (result) => ({
        status: result.status,
        attempts: result.attempts,
        lastError: result.lastError,
      }),
      (error: unknown) => error,
    );

    expect({
      failures: progress.ofType("pollFailed").map((event) => event.error),
      outcome,
      warnings: warn.mock.calls.map(([message]) => message),
    }).toEqual(expected);
  });

  test("returns timeout diagnostics with the last observed status", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const client = mockOperatorClient({
      getWorkflowExecution: () => Promise.reject(new ConnectError("busy", Code.Unavailable)),
    });
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: workflowExecution(WorkflowExecution_Status.PENDING),
    });

    const waiting = wait(client, { interval: 1000, timeout: 2500 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await waiting;

    expect(result).toMatchObject({
      id: "execution-1",
      status: "PENDING",
      statusClass: "transient",
      elapsedMs: 2500,
      attempts: 3,
      timedOut: true,
      lastError: "[unavailable] busy",
    } satisfies Partial<WorkflowWaitResult>);
    expect(getWorkflowWaitFailure(result, "success")).toMatchObject({
      code: "WORKFLOW_WAIT_TIMEOUT",
      message: expect.stringContaining("Timed out"),
      context: { executionId: "execution-1", status: "PENDING" },
    });
  });

  test("times out without another pause when a poll outlasts the timeout", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const client = mockOperatorClient({
      getWorkflowExecution: () => {
        vi.advanceTimersByTime(3000);
        return { execution: workflowExecution(WorkflowExecution_Status.RUNNING) };
      },
    });

    await expect(wait(client, { interval: 1000, timeout: 2500 })).resolves.toMatchObject({
      timedOut: true,
      attempts: 1,
    } satisfies Partial<WorkflowWaitResult>);
  });

  test("rejects with the documented code when the Platform does not find the execution", async () => {
    const client = mockOperatorClient({
      getWorkflowExecution: () =>
        Promise.reject(new ConnectError("execution not found", Code.NotFound)),
    });

    await expect(wait(client)).rejects.toMatchObject({
      code: "WORKFLOW_EXECUTION_NOT_FOUND",
      message: "Execution 'execution-1' not found.",
      context: { executionId: "execution-1" },
    });
  });

  test("rejects with the reason of a signal that aborted before the call, without a poll", async () => {
    const client = mockOperatorClient({ getWorkflowExecution: {} });

    await expect(wait(client, { signal: AbortSignal.abort("stopped") })).rejects.toBe("stopped");
    expect(client.getWorkflowExecution).not.toHaveBeenCalled();
  });

  test.each([
    {
      when: "during the pause between polls",
      abortsOnPoll: false,
      status: WorkflowExecution_Status.RUNNING,
      pollMs: 5,
    },
    {
      when: "on a poll, before the pause starts",
      abortsOnPoll: true,
      status: WorkflowExecution_Status.RUNNING,
      pollMs: 5,
    },
    {
      when: "on the poll that reaches the target",
      abortsOnPoll: true,
      status: WorkflowExecution_Status.SUCCESS,
      pollMs: 5,
    },
    {
      when: "on the poll after which the timeout passes",
      abortsOnPoll: true,
      status: WorkflowExecution_Status.RUNNING,
      timeout: 100,
      pollMs: 0,
      clockJumpMs: 200,
    },
  ])(
    "rejects with the signal's reason when it aborts $when",
    { timeout: 2000 },
    async ({ abortsOnPoll, status, timeout, pollMs, clockJumpMs }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const controller = new AbortController();
      const client = mockOperatorClient({
        getWorkflowExecution: async () => {
          await delay(pollMs);
          vi.setSystemTime(Date.now() + (clockJumpMs ?? 0));
          return { execution: workflowExecution(status) };
        },
      });
      if (!abortsOnPoll) setTimeout(() => controller.abort("stopped"), 20);

      await expect(
        wait(client, {
          interval: 60_000,
          timeout,
          signal: controller.signal,
          onProgress: (event) => {
            if (abortsOnPoll && event.type === "polled") controller.abort("stopped");
          },
        }),
      ).rejects.toBe("stopped");
      expect(client.getWorkflowExecution).toHaveBeenCalledOnce();
    },
  );

  test("rejects with the signal's reason when it aborts the poll in flight", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      getWorkflowExecution: (_request, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new ConnectError("the operation was aborted", Code.Canceled)),
          );
          controller.abort("stopped");
        }),
    });

    await expect(wait(client, { signal: controller.signal })).rejects.toBe("stopped");
  });
});
