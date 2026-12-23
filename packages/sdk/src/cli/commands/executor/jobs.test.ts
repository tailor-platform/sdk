import { stripVTControlCharacters } from "node:util";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import {
  ExecutorJobStatus,
  ExecutorTargetType,
} from "@tailor-platform/tailor-proto/executor_resource_pb";
import {
  FunctionExecution_Status,
  FunctionExecutionSchema,
  FunctionLogSeverity,
  FunctionLogSource,
} from "@tailor-platform/tailor-proto/function_resource_pb";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { aroundEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import {
  getExecutorWaitFailure,
  getExecutorWaitFailureMessage,
  jobsCommand,
  watchExecutorJobWith,
} from "./jobs";
import type { OperatorClient } from "#/cli/platform/client";
import type { ExecutorJobWatchProgressEvent } from "./watch-events";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ListExecutorJobAttemptsResponseSchema } from "@tailor-platform/tailor-proto/executor_pb";
import type { ExecutorJobSchema } from "@tailor-platform/tailor-proto/executor_resource_pb";

beforeEach(() => {
  platformLoginForTest({ workspaceId: testWorkspaceId });
});

function executorJob(status: ExecutorJobStatus): MessageInitShape<typeof ExecutorJobSchema> {
  return {
    id: "job-1",
    executorName: "my-executor",
    status,
  };
}

function attemptsReferencing(
  operationReference: string,
): MessageInitShape<typeof ListExecutorJobAttemptsResponseSchema> {
  return {
    attempts: [
      { id: "attempt-1", jobId: "job-1", status: ExecutorJobStatus.SUCCESS, operationReference },
    ],
    nextPageToken: "",
  };
}

function mockClient<K extends keyof OperatorClient = never>(
  targetType = ExecutorTargetType.WEBHOOK,
  overrides?: OperatorClientMocks<K>,
) {
  const client = withOperatorClientMocks(
    mockOperatorClient({
      getExecutorExecutor: { executor: { targetType } },
      getExecutorJob: { job: executorJob(ExecutorJobStatus.SUCCESS) },
      listExecutorJobAttempts: { attempts: [], nextPageToken: "" },
    }),
    overrides,
  );
  const deps = fakeCliDeps({ client });
  return { client, deps };
}

describe("watchExecutorJob", () => {
  let client: ReturnType<typeof mockClient<never>>["client"];
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    ({ client, deps } = mockClient());
    client.getExecutorJob
      .mockRejectedValueOnce(new ConnectError("temporarily unavailable", Code.Unavailable))
      .mockResolvedValueOnce({
        job: executorJob(ExecutorJobStatus.SUCCESS),
      });
    await runTest();
  });

  test("retries retryable job polling failures, printing nothing", async () => {
    using stderr = captureStderr();
    using _json = jsonMode(false);
    const events: ExecutorJobWatchProgressEvent[] = [];

    const result = await watchExecutorJobWith(deps, {
      onProgress: (event) => events.push(event),
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
    });

    expect(result).toMatchObject({
      targetType: "WEBHOOK",
      attempts: 2,
      timedOut: false,
      lastError: null,
      job: {
        id: "job-1",
        executorName: "my-executor",
        status: "SUCCESS",
      },
    });
    expect(result).not.toHaveProperty("warnings");
    expect(events).toEqual([
      { type: "pollFailed", target: "job", error: "[unavailable] temporarily unavailable" },
      { type: "polled", target: "job" },
      { type: "jobCompleted", job: expect.objectContaining({ id: "job-1", status: "SUCCESS" }) },
    ]);
    expect(stderr.output).toBe("");
  });

  test("prints the watch outside JSON mode when showProgress asks, and still reports it to an async listener, warning once when it rejects", async () => {
    using stderr = captureStderr();
    using _json = jsonMode(false);
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const events: ExecutorJobWatchProgressEvent[] = [];

    await watchExecutorJobWith(deps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
      // oxlint-disable-next-line typescript/no-deprecated -- pins what the deprecated option still prints
      showProgress: true,
      // oxlint-disable-next-line typescript/no-misused-promises -- an async listener type-checks against onProgress, which is what this pins
      onProgress: async (event) => {
        events.push(event);
        throw new Error("rejected");
      },
    });

    expect(stripVTControlCharacters(stderr.output)).toContain("Executor job completed: SUCCESS");
    expect(events.map((event) => event.type)).toContain("jobCompleted");
    await vi.waitFor(() => {
      expect(warn.mock.calls).toEqual([["A progress listener failed: rejected"]]);
    });
  });

  test("prints the watch when showProgress asks, with no warning without onProgress", async () => {
    using stderr = captureStderr();
    using _json = jsonMode(false);

    await watchExecutorJobWith(deps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
      // oxlint-disable-next-line typescript/no-deprecated -- pins what the deprecated option still prints
      showProgress: true,
    });

    expect(stripVTControlCharacters(stderr.output)).toContain("Executor job completed: SUCCESS");
    expect(stderr.output).not.toContain("A progress listener failed");
  });

  test("reports the job it read, whatever a listener does to the job of its jobCompleted event", async () => {
    const result = await watchExecutorJobWith(deps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
      onProgress: (event) => {
        if (event.type === "jobCompleted") event.job.status = "EDITED";
      },
    });

    expect(result.job.status).toBe("SUCCESS");
  });

  test.each([
    {
      when: "while it polls the job",
      target: ExecutorTargetType.WEBHOOK,
      lookupMs: 0,
      expected: {
        targetType: "WEBHOOK",
        elapsedMs: 2500,
        attempts: 3,
        lastError: "[unavailable] busy",
        job: { id: "job-1", executorName: "my-executor", status: "PENDING" },
      },
    },
    {
      when: "while it polls the downstream function",
      target: ExecutorTargetType.FUNCTION,
      lookupMs: 0,
      expected: {
        targetType: "FUNCTION",
        elapsedMs: 2500,
        attempts: 4,
        lastError: "[unavailable] busy",
        job: { id: "job-1", executorName: "my-executor", status: "SUCCESS" },
        functionExecutionId: "function-execution-1",
        functionStatus: "RUNNING",
      },
    },
    {
      when: "before the first poll",
      target: ExecutorTargetType.WEBHOOK,
      lookupMs: 3000,
      expected: {
        targetType: "WEBHOOK",
        elapsedMs: 3000,
        attempts: 0,
        lastError: null,
        job: { id: "job-1", executorName: "my-executor", status: "UNKNOWN" },
      },
    },
  ])(
    "returns timeout diagnostics with the last observed status when the deadline passes $when",
    async ({ target, lookupMs, expected }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const busy = () => Promise.reject(new ConnectError("busy", Code.Unavailable));
      const { client: slowClient, deps: slowDeps } = mockClient(target, {
        getExecutorExecutor: async () => {
          vi.setSystemTime(Date.now() + lookupMs);
          return { executor: { targetType: target } };
        },
        listExecutorJobAttempts: attemptsReferencing("function-execution-1"),
        getFunctionExecution: busy,
      });
      if (target === ExecutorTargetType.WEBHOOK) {
        slowClient.getExecutorJob
          .mockImplementation(busy)
          .mockResolvedValueOnce({ job: executorJob(ExecutorJobStatus.PENDING) });
      }
      slowClient.getFunctionExecution.mockResolvedValueOnce({
        execution: { status: FunctionExecution_Status.RUNNING },
      });

      const watch = watchExecutorJobWith(slowDeps, {
        executor: { name: "my-executor" },
        jobId: "job-1",
        interval: 1000,
        timeout: 2500,
      });
      await vi.advanceTimersByTimeAsync(5000);

      await expect(watch).resolves.toMatchObject({ ...expected, timedOut: true });
    },
  );

  test.each([
    {
      failing: "the log fetch",
      logsUnavailable: true,
      jobExecutions: [],
      warning: {
        type: "workflowLogsNotFetched",
        message: "Could not fetch workflow execution logs: [internal] logs unavailable",
        context: {
          workflowExecutionId: "workflow-execution-1",
          error: { code: "RPC_INTERNAL", message: "[internal] logs unavailable" },
        },
      },
    },
    {
      failing: "the log fetch of one job",
      logsUnavailable: false,
      jobExecutions: [
        {
          id: "job-execution-1",
          kind: { case: "jobFunction" as const, value: { name: "fetch" } },
          status: WorkflowJobExecution_Status.FAILED,
          executionId: "function-execution-1",
        },
      ],
      warning: {
        type: "workflowLogsNotFetched",
        message:
          "Could not fetch logs for function execution 'function-execution-1': [internal] boom",
        context: {
          workflowExecutionId: "workflow-execution-1",
          functionExecutionId: "function-execution-1",
          error: { code: "RPC_INTERNAL", message: "[internal] boom" },
        },
      },
    },
  ])(
    "preserves workflow failure status, and returns and records one warning, when $failing fails",
    async ({ logsUnavailable, jobExecutions, warning }) => {
      const failed = {
        execution: {
          id: "workflow-execution-1",
          workflowName: "daily-workflow",
          status: WorkflowExecution_Status.FAILED,
          jobExecutions,
        },
      };
      const { client: workflowClient, deps: workflowDeps } = mockClient(
        ExecutorTargetType.WORKFLOW,
        {
          listExecutorJobAttempts: attemptsReferencing("workflow-execution-1"),
          getWorkflowExecution: failed,
          getFunctionExecution: () => Promise.reject(new ConnectError("boom", Code.Internal)),
        },
      );
      if (logsUnavailable) {
        workflowClient.getWorkflowExecution
          .mockResolvedValueOnce(failed)
          .mockRejectedValueOnce(new ConnectError("logs unavailable", Code.Internal));
      }

      const { value: result, warnings } = await collectWarnings(() =>
        watchExecutorJobWith(workflowDeps, {
          executor: { name: "my-executor" },
          jobId: "job-1",
          interval: 1,
          timeout: 100,
          logs: true,
        }),
      );

      expect(result).toMatchObject({
        targetType: "WORKFLOW",
        workflowExecutionId: "workflow-execution-1",
        workflowStatus: "FAILED",
        timedOut: false,
        job: {
          id: "job-1",
          status: "SUCCESS",
        },
      });
      expect(getExecutorWaitFailure(result)).toMatchObject({
        code: "WORKFLOW_EXECUTION_FAILED",
        message: "Workflow execution 'workflow-execution-1' failed.",
        context: { jobId: "job-1", workflowExecutionId: "workflow-execution-1" },
      });
      expect(getExecutorWaitFailureMessage(result)).toBe(
        "Workflow execution 'workflow-execution-1' failed.",
      );
      expect(warnings).toMatchObject([warning]);
      expect(result.warnings).toEqual(warnings);
    },
  );

  test("reports a canceled downstream workflow as a failure", async () => {
    const { deps: workflowDeps } = mockClient(ExecutorTargetType.WORKFLOW, {
      listExecutorJobAttempts: {
        attempts: [
          {
            id: "attempt-1",
            jobId: "job-1",
            status: ExecutorJobStatus.SUCCESS,
            operationReference: "workflow-execution-1",
          },
        ],
        nextPageToken: "",
      },
      getWorkflowExecution: {
        execution: {
          id: "workflow-execution-1",
          workflowName: "daily-workflow",
          status: WorkflowExecution_Status.CANCELED,
          jobExecutions: [],
        },
      },
    });

    const result = await watchExecutorJobWith(workflowDeps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
    });

    expect(result).toMatchObject({ workflowStatus: "CANCELED", timedOut: false });
    expect(getExecutorWaitFailure(result)).toMatchObject({
      code: "WORKFLOW_EXECUTION_CANCELED",
      message: "Workflow execution 'workflow-execution-1' was canceled.",
      context: { jobId: "job-1", workflowExecutionId: "workflow-execution-1" },
    });
  });

  test("reports a canceled downstream function as a failure", async () => {
    const { deps: functionDeps } = mockClient(ExecutorTargetType.FUNCTION, {
      listExecutorJobAttempts: {
        attempts: [
          {
            id: "attempt-1",
            jobId: "job-1",
            status: ExecutorJobStatus.SUCCESS,
            operationReference: "function-execution-1",
          },
        ],
        nextPageToken: "",
      },
      getFunctionExecution: {
        execution: {
          status: FunctionExecution_Status.CANCELED,
          result: "Execution canceled",
        },
      },
    });

    const result = await watchExecutorJobWith(functionDeps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
    });

    expect(result).toMatchObject({
      targetType: "FUNCTION",
      functionExecutionId: "function-execution-1",
      functionStatus: "CANCELED",
      timedOut: false,
      job: {
        id: "job-1",
        status: "SUCCESS",
      },
    });
    expect(getExecutorWaitFailure(result)).toMatchObject({
      code: "FUNCTION_EXECUTION_CANCELED",
      message: "Function execution 'function-execution-1' was canceled.",
      context: { jobId: "job-1", functionExecutionId: "function-execution-1" },
    });
  });

  test("reports the downstream workflow's progress after the job completes", async () => {
    const { client: workflowClient, deps: workflowDeps } = mockClient(ExecutorTargetType.WORKFLOW, {
      listExecutorJobAttempts: attemptsReferencing("workflow-execution-1"),
      getWorkflowExecution: {
        execution: {
          id: "workflow-execution-1",
          workflowName: "daily-workflow",
          status: WorkflowExecution_Status.SUCCESS,
          jobExecutions: [],
        },
      },
    });
    workflowClient.getWorkflowExecution.mockResolvedValueOnce({
      execution: {
        id: "workflow-execution-1",
        workflowName: "daily-workflow",
        status: WorkflowExecution_Status.RUNNING,
        jobExecutions: [
          {
            id: "job-execution-1",
            kind: { case: "jobFunction", value: { name: "fetch" } },
            status: WorkflowJobExecution_Status.RUNNING,
          },
        ],
      },
    });
    const events: ExecutorJobWatchProgressEvent[] = [];

    await watchExecutorJobWith(workflowDeps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
      onProgress: (event) => events.push(event),
    });

    expect(events.slice(-7)).toEqual([
      { type: "jobCompleted", job: expect.objectContaining({ status: "SUCCESS" }) },
      { type: "downstreamStarted", target: "workflow", executionId: "workflow-execution-1" },
      {
        type: "workflow",
        executionId: "workflow-execution-1",
        event: { type: "statusChanged", status: "RUNNING" },
      },
      {
        type: "workflow",
        executionId: "workflow-execution-1",
        event: {
          type: "activeJobsChanged",
          status: "RUNNING",
          jobs: [expect.objectContaining({ id: "job-execution-1" })],
        },
      },
      { type: "workflow", executionId: "workflow-execution-1", event: { type: "polled" } },
      {
        type: "workflow",
        executionId: "workflow-execution-1",
        event: { type: "statusChanged", status: "SUCCESS" },
      },
      { type: "workflow", executionId: "workflow-execution-1", event: { type: "polled" } },
    ]);
  });

  test.each([
    {
      name: "the downstream function's polls",
      target: ExecutorTargetType.FUNCTION,
      reference: "function-execution-1",
      failure: new ConnectError("temporarily unavailable", Code.Unavailable),
      expected: {
        status: "SUCCESS",
        warnings: undefined,
        events: [
          { type: "downstreamStarted", target: "function", executionId: "function-execution-1" },
          {
            type: "pollFailed",
            target: "function",
            error: "[unavailable] temporarily unavailable",
          },
          { type: "polled", target: "function" },
          { type: "polled", target: "function" },
        ],
      },
    },
    {
      name: "a downstream function poll that fails for good as a tracking warning",
      target: ExecutorTargetType.FUNCTION,
      reference: "function-execution-1",
      failure: new ConnectError("boom", Code.Internal),
      expected: {
        status: undefined,
        warnings: [
          {
            type: "downstreamExecutionNotTracked",
            message: "Could not track function execution: [internal] boom",
            context: {
              executor: "my-executor",
              jobId: "job-1",
              target: "function",
              executionId: "function-execution-1",
              error: { code: "RPC_INTERNAL", message: "[internal] boom" },
            },
          },
        ],
        events: [
          { type: "downstreamStarted", target: "function", executionId: "function-execution-1" },
        ],
      },
    },
    {
      name: "a downstream workflow poll that fails for good as a tracking warning",
      target: ExecutorTargetType.WORKFLOW,
      reference: "workflow-execution-1",
      failure: new ConnectError("boom", Code.Internal),
      expected: {
        status: undefined,
        warnings: [
          {
            type: "downstreamExecutionNotTracked",
            message: "Could not track workflow execution: [internal] boom",
            context: {
              executor: "my-executor",
              jobId: "job-1",
              target: "workflow",
              executionId: "workflow-execution-1",
              error: { code: "RPC_INTERNAL", message: "[internal] boom" },
            },
          },
        ],
        events: [
          { type: "downstreamStarted", target: "workflow", executionId: "workflow-execution-1" },
        ],
      },
    },
  ])("reports $name", async ({ target, reference, failure, expected }) => {
    const { client: downstreamClient, deps: downstreamDeps } = mockClient(target, {
      listExecutorJobAttempts: attemptsReferencing(reference),
      getFunctionExecution: { execution: { status: FunctionExecution_Status.SUCCESS } },
      getWorkflowExecution: {},
    });
    downstreamClient.getFunctionExecution
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ execution: { status: FunctionExecution_Status.RUNNING } });
    downstreamClient.getWorkflowExecution.mockRejectedValueOnce(failure);
    const events: ExecutorJobWatchProgressEvent[] = [];

    const { value: result, warnings } = await collectWarnings(() =>
      watchExecutorJobWith(downstreamDeps, {
        executor: { name: "my-executor" },
        jobId: "job-1",
        interval: 1,
        timeout: 100,
        onProgress: (event) => events.push(event),
      }),
    );

    expect({
      executionId: result.functionExecutionId ?? result.workflowExecutionId,
      timedOut: result.timedOut,
      lastError: result.lastError,
      status: result.functionStatus ?? result.workflowStatus,
      warnings: result.warnings,
      events: events.slice(2),
    }).toEqual({ executionId: reference, timedOut: false, lastError: null, ...expected });
    expect(warnings).toEqual(result.warnings ?? []);
  });

  test.each([
    { what: "the executor loads", target: ExecutorTargetType.WEBHOOK, rpc: "getExecutorExecutor" },
    { what: "the job is polled", target: ExecutorTargetType.WEBHOOK, rpc: "getExecutorJob" },
    {
      what: "the job's attempts load",
      target: ExecutorTargetType.WEBHOOK,
      rpc: "listExecutorJobAttempts",
    },
    {
      what: "the downstream workflow is polled",
      target: ExecutorTargetType.WORKFLOW,
      rpc: "getWorkflowExecution",
    },
    {
      what: "the downstream function is polled",
      target: ExecutorTargetType.FUNCTION,
      rpc: "getFunctionExecution",
    },
  ] as const)(
    "rejects with the reason of a signal that aborts while $what",
    async ({ target, rpc }) => {
      const controller = new AbortController();
      const reference =
        target === ExecutorTargetType.FUNCTION ? "function-execution-1" : "workflow-execution-1";
      const abortedRequest = (called: typeof rpc, signal: AbortSignal | undefined) => {
        if (called !== rpc) return Promise.resolve();
        controller.abort("stopped");
        return signal?.aborted
          ? Promise.reject(new ConnectError("the operation was aborted", Code.Canceled))
          : Promise.resolve();
      };
      const { client: abortingClient, deps: abortingDeps } = mockClient(target, {
        getExecutorExecutor: async (_request, options) => {
          await abortedRequest("getExecutorExecutor", options?.signal);
          return { executor: { targetType: target } };
        },
        getExecutorJob: async (_request, options) => {
          await abortedRequest("getExecutorJob", options?.signal);
          return { job: executorJob(ExecutorJobStatus.SUCCESS) };
        },
        listExecutorJobAttempts: async (_request, options) => {
          await abortedRequest("listExecutorJobAttempts", options?.signal);
          return attemptsReferencing(reference);
        },
        getWorkflowExecution: async (_request, options) => {
          await abortedRequest("getWorkflowExecution", options?.signal);
          return {
            execution: {
              id: "workflow-execution-1",
              workflowName: "daily-workflow",
              status: WorkflowExecution_Status.SUCCESS,
              jobExecutions: [],
            },
          };
        },
        getFunctionExecution: async (_request, options) => {
          await abortedRequest("getFunctionExecution", options?.signal);
          return { execution: { status: FunctionExecution_Status.SUCCESS } };
        },
      });

      await expect(
        watchExecutorJobWith(abortingDeps, {
          executor: { name: "my-executor" },
          jobId: "job-1",
          interval: 1,
          timeout: 100,
          signal: controller.signal,
        }),
      ).rejects.toBe("stopped");
      expect(abortingClient[rpc]).toHaveBeenCalledWith(expect.anything(), {
        signal: controller.signal,
      });
    },
  );

  test.each([
    { target: "job", events: ["polled", "jobCompleted"] },
    { target: "function", events: ["polled", "jobCompleted", "downstreamStarted", "polled"] },
  ])(
    "rejects with the reason of a signal that aborts on the $target's final poll",
    async ({ target, events: expected }) => {
      const controller = new AbortController();
      const { deps: functionDeps } = mockClient(ExecutorTargetType.FUNCTION, {
        listExecutorJobAttempts: async (_request, options) => {
          if (options?.signal?.aborted) {
            throw new ConnectError("the operation was aborted", Code.Canceled);
          }
          return attemptsReferencing("function-execution-1");
        },
        getFunctionExecution: { execution: { status: FunctionExecution_Status.SUCCESS } },
      });
      const events: string[] = [];

      await expect(
        watchExecutorJobWith(functionDeps, {
          executor: { name: "my-executor" },
          jobId: "job-1",
          interval: 1,
          timeout: 100,
          signal: controller.signal,
          onProgress: (event) => {
            events.push(event.type);
            if (event.type === "polled" && event.target === target) controller.abort("stopped");
          },
        }),
      ).rejects.toBe("stopped");
      expect(events).toEqual(expected);
    },
  );

  test("stops the pause between polls of the downstream function with the reason of a signal that aborts", async () => {
    const controller = new AbortController();
    const { deps: functionDeps } = mockClient(ExecutorTargetType.FUNCTION, {
      listExecutorJobAttempts: attemptsReferencing("function-execution-1"),
      getFunctionExecution: { execution: { status: FunctionExecution_Status.RUNNING } },
    });

    await expect(
      watchExecutorJobWith(functionDeps, {
        executor: { name: "my-executor" },
        jobId: "job-1",
        interval: 60_000,
        signal: controller.signal,
        onProgress: (event) => {
          if (event.type === "polled" && event.target === "function") {
            setTimeout(() => controller.abort("stopped"), 5);
          }
        },
      }),
    ).rejects.toBe("stopped");
  });

  const notFound = () => Promise.reject(new ConnectError("execution not found", Code.NotFound));

  test.each([
    {
      name: "function execution the Platform does not find",
      target: ExecutorTargetType.FUNCTION,
      respond: notFound,
      message:
        "Could not track function execution: Function execution 'execution-1' not found. [not_found] execution not found",
      code: "FUNCTION_EXECUTION_NOT_FOUND",
    },
    {
      name: "function execution missing from the response",
      target: ExecutorTargetType.FUNCTION,
      respond: () => Promise.resolve({}),
      message: "Could not track function execution: Function execution 'execution-1' not found.",
      code: "FUNCTION_EXECUTION_NOT_FOUND",
    },
    {
      name: "workflow execution the Platform does not find",
      target: ExecutorTargetType.WORKFLOW,
      respond: notFound,
      message:
        "Could not track workflow execution: Execution 'execution-1' not found. [not_found] execution not found",
      code: "WORKFLOW_EXECUTION_NOT_FOUND",
    },
  ])(
    "reports a downstream $name as a tracking warning",
    async ({ target, respond, message, code }) => {
      const { deps: downstreamDeps } = mockClient(target, {
        listExecutorJobAttempts: attemptsReferencing("execution-1"),
        getFunctionExecution: respond,
        getWorkflowExecution: respond,
      });

      const result = await watchExecutorJobWith(downstreamDeps, {
        executor: { name: "my-executor" },
        jobId: "job-1",
        interval: 1,
        timeout: 100,
      });

      expect(result.warnings).toMatchObject([
        {
          type: "downstreamExecutionNotTracked",
          message,
          context: { error: { code, context: { executionId: "execution-1" } } },
        },
      ]);
    },
  );

  test.each([
    {
      name: "executor with --wait",
      rpc: "getExecutorExecutor",
      flags: ["--wait"],
      expected: {
        code: "EXECUTOR_NOT_FOUND",
        message: "Executor 'my-executor' not found.",
        context: { executor: "my-executor" },
      },
    },
    ...[["--wait"], []].map((flags) => ({
      name: ["job", ...flags].join(" with "),
      rpc: "getExecutorJob" as const,
      flags,
      expected: {
        code: "EXECUTOR_JOB_NOT_FOUND",
        message: "Job 'job-1' not found for executor 'my-executor'.",
        context: { executor: "my-executor", jobId: "job-1" },
      },
    })),
  ] as const)(
    "fails with the documented code when the Platform does not find the $name",
    async ({ rpc, flags, expected }) => {
      using _stderr = captureStderr();
      const { client: missingClient, deps: missingDeps } = mockClient();
      missingClient[rpc].mockRejectedValue(new ConnectError("not found", Code.NotFound));

      const result = await runCommand(jobsCommand, ["my-executor", "job-1", ...flags], {
        deps: missingDeps,
      });

      expect(result.error).toMatchObject(expected);
    },
  );

  test.each([
    { name: "downstream workflow's wait", target: ExecutorTargetType.WORKFLOW, failingCall: 1 },
    {
      name: "downstream workflow's log fetch",
      target: ExecutorTargetType.WORKFLOW,
      failingCall: 2,
    },
    { name: "downstream function's wait", target: ExecutorTargetType.FUNCTION, failingCall: 1 },
  ])("rejects with an SDK error from the $name", async ({ target, failingCall }) => {
    const bug = new TypeError("bug");
    const succeeded = {
      execution: {
        id: "workflow-execution-1",
        workflowName: "daily-workflow",
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: [],
      },
    };
    const { client: downstreamClient, deps: downstreamDeps } = mockClient(target, {
      listExecutorJobAttempts: attemptsReferencing("downstream-execution-1"),
      getWorkflowExecution: succeeded,
      getFunctionExecution: () => Promise.reject(bug),
    });
    if (failingCall === 1) downstreamClient.getWorkflowExecution.mockRejectedValueOnce(bug);
    else
      downstreamClient.getWorkflowExecution
        .mockResolvedValueOnce(succeeded)
        .mockRejectedValueOnce(bug);

    await expect(
      watchExecutorJobWith(downstreamDeps, {
        executor: { name: "my-executor" },
        jobId: "job-1",
        interval: 1,
        timeout: 100,
        logs: true,
      }),
    ).rejects.toBe(bug);
  });

  test("rejects with the reason of a signal that aborts while the downstream workflow's logs load", async () => {
    const controller = new AbortController();
    const succeeded = {
      execution: {
        id: "workflow-execution-1",
        workflowName: "daily-workflow",
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: [
          {
            id: "job-execution-1",
            kind: { case: "jobFunction" as const, value: { name: "fetch" } },
            status: WorkflowJobExecution_Status.SUCCESS,
            executionId: "function-execution-1",
          },
        ],
      },
    };
    const { client: workflowClient, deps: workflowDeps } = mockClient(ExecutorTargetType.WORKFLOW, {
      listExecutorJobAttempts: attemptsReferencing("workflow-execution-1"),
      getWorkflowExecution: succeeded,
      getFunctionExecution: async () => {
        controller.abort("stopped");
        return { execution: { status: FunctionExecution_Status.SUCCESS } };
      },
    });

    await expect(
      watchExecutorJobWith(workflowDeps, {
        executor: { name: "my-executor" },
        jobId: "job-1",
        interval: 1,
        timeout: 100,
        logs: true,
        signal: controller.signal,
      }),
    ).rejects.toBe("stopped");
    expect(workflowClient.getWorkflowExecution).toHaveBeenLastCalledWith(expect.anything(), {
      signal: controller.signal,
    });
    expect(workflowClient.getFunctionExecution).toHaveBeenCalledWith(expect.anything(), {
      signal: controller.signal,
    });
  });

  test("logs an error that onProgress throws as a warning, without a retry, and finishes the watch", async () => {
    using stderr = captureStderr();
    using _json = jsonMode(false);
    const { deps: workflowDeps } = mockClient(ExecutorTargetType.WORKFLOW, {
      listExecutorJobAttempts: attemptsReferencing("workflow-execution-1"),
      getWorkflowExecution: {
        execution: {
          id: "workflow-execution-1",
          workflowName: "daily-workflow",
          status: WorkflowExecution_Status.SUCCESS,
          jobExecutions: [],
        },
      },
    });

    const result = await watchExecutorJobWith(workflowDeps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      timeout: 100,
      onProgress: (event) => {
        if (event.type === "polled" && event.target === "job") {
          throw new ConnectError("callback failed", Code.Unavailable);
        }
      },
    });

    expect(result).toMatchObject({
      attempts: 2,
      lastError: null,
      job: { status: "SUCCESS" },
      workflowStatus: "SUCCESS",
    });
    expect(result).not.toHaveProperty("warnings");
    expect(stripVTControlCharacters(stderr.output)).toContain(
      "A progress listener failed: [unavailable] callback failed",
    );
  });
});

describe("downstream logs", () => {
  const functionExecution = create(FunctionExecutionSchema, {
    id: "function-execution-1",
    status: FunctionExecution_Status.SUCCESS,
    logEntries: [
      {
        message: "step 1\nstep 2",
        severity: FunctionLogSeverity.INFO,
        source: FunctionLogSource.USER,
      },
      {
        message: "runs close to the limit\nmove long work elsewhere",
        severity: FunctionLogSeverity.WARNING,
        source: FunctionLogSource.PLATFORM,
      },
    ],
  });

  test("marks function log lines the Platform wrote", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient(ExecutorTargetType.FUNCTION, {
      listExecutorJobAttempts: attemptsReferencing("function-execution-1"),
      getFunctionExecution: { execution: functionExecution },
    });

    await runCommand(jobsCommand, ["my-executor", "job-1", "-W", "-l", "-i", "1ms"], { deps });

    expect(stripVTControlCharacters(stderr.output)).toContain(
      "  Logs:\n    step 1\n    step 2\n    [PLATFORM] runs close to the limit\n    [PLATFORM] move long work elsewhere\n",
    );
  });

  test("reports the source of each function log entry", async () => {
    const { deps } = mockClient(ExecutorTargetType.FUNCTION, {
      listExecutorJobAttempts: attemptsReferencing("function-execution-1"),
      getFunctionExecution: { execution: functionExecution },
    });

    const result = await watchExecutorJobWith(deps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      logs: true,
    });

    expect(result.functionLogEntries).toMatchObject([
      { message: "step 1\nstep 2", source: "USER" },
      { message: "runs close to the limit\nmove long work elsewhere", source: "PLATFORM" },
    ]);
  });

  test("marks workflow job log lines the Platform wrote and reports their source", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient(ExecutorTargetType.WORKFLOW, {
      listExecutorJobAttempts: attemptsReferencing("workflow-execution-1"),
      getWorkflowExecution: {
        execution: {
          id: "workflow-execution-1",
          workflowName: "daily-workflow",
          status: WorkflowExecution_Status.SUCCESS,
          jobExecutions: [
            {
              id: "job-execution-1",
              stackedJobName: "main/fetch#0",
              kind: { case: "jobFunction", value: { name: "fetch" } },
              status: WorkflowJobExecution_Status.SUCCESS,
              executionId: "function-execution-1",
            },
          ],
        },
      },
      getFunctionExecution: { execution: functionExecution },
    });

    const result = await watchExecutorJobWith(deps, {
      executor: { name: "my-executor" },
      jobId: "job-1",
      interval: 1,
      logs: true,
    });
    await runCommand(jobsCommand, ["my-executor", "job-1", "-W", "-l", "-i", "1ms"], { deps });

    expect(result.workflowJobLogs?.[0]).toMatchObject({
      jobExecutionId: "job-execution-1",
      kind: { type: "jobFunction", name: "fetch" },
    });
    expect(result.workflowJobLogs?.[0]).not.toHaveProperty("jobName");
    expect(stripVTControlCharacters(stderr.output)).toContain("  Job: fetch (job-execution-1)\n");
    expect(result.workflowJobLogs?.[0]?.logEntries).toMatchObject([
      { source: "USER" },
      { source: "PLATFORM" },
    ]);
    expect(stripVTControlCharacters(stderr.output)).toContain(
      "    Logs:\n      step 1\n      step 2\n      [PLATFORM] runs close to the limit\n      [PLATFORM] move long work elsewhere\n",
    );
  });

  test("heads a workflow job of an unknown kind with its id alone", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient(ExecutorTargetType.WORKFLOW, {
      listExecutorJobAttempts: attemptsReferencing("workflow-execution-1"),
      getWorkflowExecution: {
        execution: {
          id: "workflow-execution-1",
          workflowName: "daily-workflow",
          status: WorkflowExecution_Status.SUCCESS,
          jobExecutions: [
            {
              id: "job-execution-9",
              kind: { case: undefined },
              status: WorkflowJobExecution_Status.SUCCESS,
              executionId: "function-execution-1",
            },
          ],
        },
      },
      getFunctionExecution: { execution: functionExecution },
    });

    await runCommand(jobsCommand, ["my-executor", "job-1", "-W", "-l", "-i", "1ms"], { deps });

    expect(stripVTControlCharacters(stderr.output)).toContain("  Job: job-execution-9\n");
  });
});
