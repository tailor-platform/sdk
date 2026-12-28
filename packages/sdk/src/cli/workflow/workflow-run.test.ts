import { setTimeout as delay } from "node:timers/promises";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { FunctionExecution_Status } from "@tailor-platform/tailor-proto/function_resource_pb";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { writeMetadataLabelsDirect } from "#/cli/deploy/label";
import { CLIError } from "#/cli/errors/errors";
import { type CollectedWarnings, collectWarnings } from "#/cli/errors/warnings";
import { markGated, sendGate } from "#/cli/platform/call-signal";
import { createConcurrencyProbe } from "#/cli/test-helpers/concurrency-probe";
import { freezeDate, neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { matchesStatusFilter } from "#/cli/test-helpers/status-filter";
import { activeWorkflowExecutionFilter } from "#/cli/workflow/temporary-workflow";
import {
  assertPollInterval,
  assertWaitTimeout,
  assertWorkflowArg,
  awaitWorkflowRun,
  reclaimFinishedWorkflowRuns,
  reclaimWorkflowRuns,
  startWorkflowRun,
  pruneHint,
  type WorkflowRunOutcome,
  workflowRunHints,
} from "./workflow-run";
import {
  createRunId,
  functionRunResourceName,
  workflowRunJobFunctionName,
  workflowRunLabels,
} from "./workflow-run-labels";
import type { ScriptInvoker } from "#/cli/function/script-executor";
import type * as LoggerModule from "#/cli/ui/logger";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { FilterSchema } from "@tailor-platform/tailor-proto/resource_pb";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock(import("#/cli/ui/logger"), async (importOriginal) => ({
  ...(await importOriginal()),
  logger,
}));

vi.mock("#/cli/deploy/label", async (importOriginal) => ({
  ...(await importOriginal()),
  writeMetadataLabelsDirect: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(writeMetadataLabelsDirect).mockClear();
  vi.mocked(logger.warn).mockClear();
});

const invoker = { namespace: "auth", machineUserName: "runner" } as ScriptInvoker;
const now = new Date("2026-11-18T13:00:00Z");
const runId = createRunId(now, "aaaaaa");

interface ClientOptions {
  status?: WorkflowExecution_Status;
  result?: string;
  jobStatus?: WorkflowJobExecution_Status;
}

function createClient(options: ClientOptions = {}) {
  return mockOperatorClient({
    getAuthMachineUser: async () => ({ machineUser: {} }),
    createFunctionRegistry: async () => ({}),
    createWorkflowJobFunction: async () => ({ jobFunction: { version: 1n } }),
    createWorkflow: async () => ({ workflow: { id: "wf-1" } }),
    startWorkflow: async () => ({ executionId: "exec-1" }),
    getWorkflowExecution: async () => ({
      execution: {
        status: options.status ?? WorkflowExecution_Status.SUCCESS,
        jobExecutions: [
          {
            executionId: "fn-1",
            status: options.jobStatus,
            kind: { case: "jobFunction", value: { name: "job" } },
            position: { depth: 0, parentWorkflowJobExecutionId: "" },
          },
        ],
      },
    }),
    getFunctionExecution: async () => ({
      execution: { logEntries: [{ message: "hello" }], result: options.result ?? '{"ok":true}' },
    }),
    deleteWorkflow: async () => ({}),
    deleteWorkflowJobFunction: async () => ({}),
    deleteFunctionRegistry: async () => ({}),
  });
}

function startInStaging(client: ReturnType<typeof createClient>) {
  return startWorkflowRun({
    client,
    workspaceId: "ws",
    signal: undefined,
    profile: "staging",
    runId,
    mainJobName: "main",
    jobs: [{ jobName: "main", code: "" }],
    description: "d",
    invoker,
    arg: undefined,
  });
}

describe("startWorkflowRun", () => {
  test("registers the main job under the run's name and starts it with the argument", async () => {
    const client = createClient();
    const started = await startWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      runId,
      mainJobName: "main",
      jobs: [{ jobName: "main", code: "export async function main() {}" }],
      description: "workflow run",
      invoker,
      arg: { n: 1 },
    });

    expect(started).toEqual({
      runId,
      name: `tmp-run-${runId}`,
      functionNames: [`tmp-run-${runId}-main`],
      jobNames: { [`tmp-run-${runId}-main`]: "main" },
      workflowId: "wf-1",
      executionId: "exec-1",
    });
    expect(client.startWorkflow.mock.calls[0]?.[0].arg).toBe('{"n":1}');
  });

  test("labels the function, job function and workflow with the run key and no owner", async () => {
    const client = createClient();
    await startWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      runId,
      mainJobName: "main",
      jobs: [{ jobName: "main", code: "" }],
      description: "d",
      invoker,
      arg: undefined,
    });

    const writes = vi.mocked(writeMetadataLabelsDirect).mock.calls.map(([, write]) => write);
    expect(writes.map((write) => write.trn.split(":").at(-2))).toEqual([
      "function_registry",
      "workflow_job_function",
      "workflow",
    ]);
    for (const write of writes) {
      expect(write.labels).toEqual(workflowRunLabels({ runId }));
    }
  });

  describe("for a workflow job and the jobs it starts", () => {
    const jobRun = (client: ReturnType<typeof createClient>) =>
      startWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        runId,
        mainJobName: "process-order",
        jobs: [
          { jobName: "process-order", code: "// parent" },
          { jobName: "validate-order", code: "// child" },
        ],
        description: "d",
        invoker,
        arg: { id: "1" },
      });

    test("registers one function and job function per job under names no deployed job has", async () => {
      const client = createClient();
      await jobRun(client);

      expect(client.createWorkflowJobFunction.mock.calls.map(([request]) => request)).toEqual([
        expect.objectContaining({
          jobFunctionName: `tmp-run-${runId}-process-order`,
          scriptRef: `tmp-run-${runId}-process-order`,
        }),
        expect.objectContaining({
          jobFunctionName: `tmp-run-${runId}-validate-order`,
          scriptRef: `tmp-run-${runId}-validate-order`,
        }),
      ]);
      expect(client.createFunctionRegistry).toHaveBeenCalledTimes(2);
    });

    test("makes the selected job the main job of the workflow and lists every job in it", async () => {
      const client = createClient();
      await jobRun(client);

      expect(client.createWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowName: `tmp-run-${runId}`,
          mainJobFunctionName: `tmp-run-${runId}-process-order`,
          jobFunctions: {
            [`tmp-run-${runId}-process-order`]: 1n,
            [`tmp-run-${runId}-validate-order`]: 1n,
          },
        }),
      );
    });

    test("labels every resource with the job key and no owner", async () => {
      const client = createClient();
      await jobRun(client);

      const writes = vi.mocked(writeMetadataLabelsDirect).mock.calls.map(([, write]) => write);
      expect(writes).toHaveLength(5);
      for (const write of writes) {
        expect(write.labels).toEqual(workflowRunLabels({ runId }));
      }
    });

    test("removes every function and job function it registered when the start is refused", async () => {
      const client = createClient();
      client.startWorkflow.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));

      await expect(jobRun(client)).rejects.toThrow("denied");

      expect(client.deleteWorkflowJobFunction).toHaveBeenCalledTimes(2);
      expect(client.deleteFunctionRegistry).toHaveBeenCalledTimes(2);
    });

    test("waits for a run without a time limit when the wait is unlimited", async () => {
      const client = createClient();
      const started = await jobRun(client);

      const outcome = await awaitWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        started,
        pollInterval: 1,
        timeoutMs: Number.POSITIVE_INFINITY,
      });

      expect(outcome.state).toBe("finished");
    });

    test("removes all of them once the run finishes", async () => {
      const client = createClient();
      const started = await jobRun(client);

      await awaitWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        started,
        pollInterval: 1,
        timeoutMs: 1000,
      });

      expect(client.deleteWorkflowJobFunction).toHaveBeenCalledTimes(2);
      expect(client.deleteFunctionRegistry).toHaveBeenCalledTimes(2);
    });
  });

  test("removes what it registered when the start is refused", async () => {
    const client = createClient();
    client.startWorkflow.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));

    await expect(
      startWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        runId,
        mainJobName: "main",
        jobs: [{ jobName: "main", code: "" }],
        description: "d",
        invoker,
        arg: undefined,
      }),
    ).rejects.toThrow("denied");
    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
    expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
  });

  test("names the workspace and profile when what it registered cannot be removed", async () => {
    const client = createClient();
    client.startWorkflow.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
    client.deleteWorkflow.mockRejectedValueOnce(new ConnectError("boom", Code.Unavailable));

    await expect(startInStaging(client)).rejects.toThrow("denied");
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "`tailor workflow prune --workspace-id=ws --profile=staging` retries the removal",
      ),
    );
  });
});

describe("startWorkflowRun when a label write fails before the start", () => {
  test("suggests pruning unlabeled resources when the function cannot be removed", async () => {
    const client = createClient();
    vi.mocked(writeMetadataLabelsDirect).mockRejectedValueOnce(
      new ConnectError("boom", Code.Unavailable),
    );
    client.deleteFunctionRegistry.mockRejectedValue(new ConnectError("boom", Code.Unavailable));

    await expect(startInStaging(client)).rejects.toThrow("boom");
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "`tailor workflow prune --include-unlabeled --workspace-id=ws --profile=staging` retries the removal",
      ),
    );
  });
});

describe("startWorkflowRun when the start outcome is unknown", () => {
  test("keeps the resources, since an execution may have been created", async () => {
    const client = createClient();
    client.startWorkflow.mockRejectedValueOnce(new ConnectError("reset", Code.Unavailable));

    await expect(startInStaging(client)).rejects.toThrow("reset");
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "`tailor workflow prune --workspace-id=ws --profile=staging` removes them",
      ),
    );
  });
});

describe("startWorkflowRun with a machine user that does not exist", () => {
  test("fails before anything is registered, naming the machine user", async () => {
    const client = createClient();
    client.getAuthMachineUser.mockRejectedValueOnce(new ConnectError("nope", Code.NotFound));

    await expect(
      startWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        runId,
        mainJobName: "main",
        jobs: [{ jobName: "main", code: "" }],
        description: "d",
        invoker,
        arg: undefined,
      }),
    ).rejects.toThrow(/runner/);
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
    expect(client.startWorkflow).not.toHaveBeenCalled();
  });
});

describe("startWorkflowRun when a later name is already taken", () => {
  const jobRun = (client: ReturnType<typeof createClient>) =>
    startWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      runId,
      mainJobName: "process-order",
      jobs: [
        { jobName: "process-order", code: "// parent" },
        { jobName: "validate-order", code: "// child" },
      ],
      description: "d",
      invoker,
      arg: undefined,
    });
  const parent = workflowRunJobFunctionName(runId, "process-order");
  const child = workflowRunJobFunctionName(runId, "validate-order");

  test("removes the function it registered but not the one that already existed", async () => {
    const client = createClient();
    client.createFunctionRegistry
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new ConnectError("exists", Code.AlreadyExists));

    await expect(jobRun(client)).rejects.toThrow("exists");

    expect(client.deleteFunctionRegistry.mock.calls).toEqual([
      [{ workspaceId: "ws", name: parent }, { signal: expect.any(AbortSignal) }],
    ]);
    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("removes the job function it created but not the one that already existed", async () => {
    const client = createClient();
    client.createWorkflowJobFunction
      .mockResolvedValueOnce({ jobFunction: { version: 1n } })
      .mockRejectedValueOnce(new ConnectError("exists", Code.AlreadyExists));

    await expect(jobRun(client)).rejects.toThrow("exists");

    expect(client.deleteWorkflowJobFunction.mock.calls).toEqual([
      [{ workspaceId: "ws", jobFunctionName: parent }, { signal: expect.any(AbortSignal) }],
    ]);
    expect(
      client.deleteFunctionRegistry.mock.calls.map(([request]) => request.name).toSorted(),
    ).toEqual([child, parent].toSorted());
  });
});

describe("startWorkflowRun with two jobs that get the same name", () => {
  test("refuses the run before registering anything, naming both jobs", async () => {
    const longName = "send-the-quarterly-compliance-report-to-every-region";
    const shortened = workflowRunJobFunctionName(runId, longName).slice(`tmp-run-${runId}-`.length);
    const client = createClient();

    await expect(
      startWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        runId,
        mainJobName: longName,
        jobs: [
          { jobName: longName, code: "" },
          { jobName: shortened, code: "" },
        ],
        description: "d",
        invoker,
        arg: undefined,
      }),
    ).rejects.toMatchObject({
      code: "WORKFLOW_RUN_JOB_NAME_COLLISION",
      message: expect.stringContaining(shortened),
    });
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
  });
});

describe("startWorkflowRun when the run name is already taken", () => {
  test("removes nothing, because this invocation created nothing", async () => {
    const client = createClient();
    client.createFunctionRegistry.mockRejectedValueOnce(
      new ConnectError("exists", Code.AlreadyExists),
    );

    await expect(
      startWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        runId,
        mainJobName: "main",
        jobs: [{ jobName: "main", code: "" }],
        description: "d",
        invoker,
        arg: undefined,
      }),
    ).rejects.toThrow("exists");
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });
});

const mainFunctionName = workflowRunJobFunctionName(runId, "main");
const started = {
  runId,
  name: `tmp-run-${runId}`,
  functionNames: [mainFunctionName],
  jobNames: { [mainFunctionName]: "main" },
  workflowId: "wf-1",
  executionId: "exec-1",
};

describe("awaitWorkflowRun", () => {
  test("reports the script's result and removes the resources once it finishes", async () => {
    const client = createClient();
    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toEqual({
      state: "finished",
      result: { success: true, logs: "hello", result: '{"ok":true}', jobFunctionName: "job" },
      jobExecutions: expect.any(Array),
    });
    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
    expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
  });

  test("leaves the resources in place when the wait times out", async () => {
    const client = createClient({ status: WorkflowExecution_Status.RUNNING });
    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 5,
    });

    expect(outcome).toEqual({ state: "timedOut" });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });
});

describe("awaitWorkflowRun reading the jobs of a run that is still going", () => {
  const jobRow = (id: string, name: string, status: WorkflowJobExecution_Status) => ({
    id,
    executionId: `fn-${id}`,
    status,
    kind: { case: "jobFunction" as const, value: { name } },
  });
  const childRow = (
    id: string,
    parent: string,
    callIndex: number,
    status: WorkflowJobExecution_Status,
  ) => ({
    ...jobRow(id, id, status),
    position: { depth: 1, parentWorkflowJobExecutionId: parent, callIndex },
  });
  const waitRow = (parent: string, callIndex: number) => ({
    id: "wait",
    executionId: "00000000-0000-0000-0000-000000000000",
    status: WorkflowJobExecution_Status.WAITING,
    kind: { case: "wait" as const, value: { key: "approval" } },
    position: { depth: 2, parentWorkflowJobExecutionId: parent, callIndex },
  });
  const suspendRecord = (callIndex: number, jobName: string, arg: unknown) =>
    JSON.stringify({ arg, arg_hash: "h", call_index: callIndex, job_name: jobName });

  function goingClient(polls: object[][], results: Record<string, string>) {
    const client = createClient();
    for (const jobExecutions of polls) {
      client.getWorkflowExecution.mockResolvedValueOnce({
        execution: { status: WorkflowExecution_Status.RUNNING, jobExecutions },
      });
    }
    client.getFunctionExecution.mockImplementation(async (request) => {
      const id = (request as { executionId: string }).executionId;
      return { execution: { logEntries: [{ message: `log ${id}` }], result: results[id] ?? "" } };
    });
    return client;
  }

  async function follow(client: ReturnType<typeof createClient>, readLiveJobs = true) {
    const onActive = vi.fn();
    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
      readLiveJobs,
      onActive,
    });
    return { outcome, polls: onActive.mock.calls.map(([jobs]) => jobs) };
  }

  test("hands over the logs and result of a job that has finished", async () => {
    const client = goingClient([[jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)]], {
      "fn-a": '{"n":1}',
    });

    const { polls } = await follow(client);

    expect(polls[0]).toMatchObject([{ id: "a", logs: "log fn-a", result: '{"n":1}' }]);
  });

  test("hands over the argument a suspended job gave the job it waits for", async () => {
    const client = goingClient(
      [
        [
          jobRow("main", "main", WorkflowJobExecution_Status.SUSPEND),
          childRow("first", "main", 0, WorkflowJobExecution_Status.SUCCESS),
          childRow("second", "main", 1, WorkflowJobExecution_Status.RUNNING),
        ],
      ],
      { "fn-main": suspendRecord(1, "second", { orderId: "order-1" }) },
    );

    const { polls } = await follow(client);

    const jobs = polls[0];
    expect(jobs[2]).toMatchObject({ id: "second", arg: '{"orderId":"order-1"}' });
    expect(jobs[1]).not.toHaveProperty("arg");
    expect(jobs[0]).not.toHaveProperty("result");
  });

  test("hands over what a wait was given", async () => {
    const client = goingClient(
      [[jobRow("main", "main", WorkflowJobExecution_Status.SUSPEND), waitRow("main", 0)]],
      { "fn-main": suspendRecord(0, "__wait:approval", { orderId: "order-1" }) },
    );

    const { polls } = await follow(client);

    expect(polls[0][1]).toMatchObject({ id: "wait", arg: '{"orderId":"order-1"}' });
  });

  test("keeps the argument of a job in the finished run", async () => {
    const client = goingClient(
      [
        [
          jobRow("main", "main", WorkflowJobExecution_Status.SUSPEND),
          childRow("first", "main", 0, WorkflowJobExecution_Status.RUNNING),
        ],
      ],
      { "fn-main": suspendRecord(0, "first", { n: 3 }) },
    );
    client.getWorkflowExecution.mockResolvedValue({
      execution: {
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: [
          jobRow("main", "main", WorkflowJobExecution_Status.SUCCESS),
          childRow("first", "main", 0, WorkflowJobExecution_Status.SUCCESS),
        ],
      },
    });

    const { outcome } = await follow(client);

    expect(outcome).toMatchObject({ jobExecutions: [{ id: "main" }, { arg: '{"n":3}' }] });
  });

  test("reads a finished job once, however long the run goes on", async () => {
    const rows = [jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)];
    const client = goingClient([rows, rows, rows], { "fn-a": "1" });
    client.getWorkflowExecution.mockResolvedValue({
      execution: { status: WorkflowExecution_Status.SUCCESS, jobExecutions: [] },
    });

    const { polls } = await follow(client);

    expect(polls).toHaveLength(3);
    expect(polls[2]).toMatchObject([{ result: "1" }]);
    expect(
      client.getFunctionExecution.mock.calls.filter(
        ([request]) => (request as { executionId: string }).executionId === "fn-a",
      ),
    ).toHaveLength(1);
  });

  test("reports a job it could not read without its output, and reads it again later", async () => {
    const rows = [jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)];
    const client = goingClient([rows, rows], { "fn-a": "1" });
    client.getFunctionExecution.mockRejectedValueOnce(
      new ConnectError("denied", Code.PermissionDenied),
    );

    const { polls } = await follow(client);

    expect(polls[0][0]).not.toHaveProperty("result");
    expect(polls[1]).toMatchObject([{ result: "1" }]);
  });

  test("hands over the argument a failed job had given the job it waited for", async () => {
    const client = goingClient(
      [
        [
          jobRow("main", "main", WorkflowJobExecution_Status.FAILED),
          childRow("first", "main", 0, WorkflowJobExecution_Status.FAILED),
        ],
      ],
      { "fn-main": suspendRecord(0, "first", { n: 3 }) },
    );

    const { polls } = await follow(client);

    expect(polls[0][1]).toMatchObject({ id: "first", arg: '{"n":3}' });
  });

  test("keeps the argument first read from the finished run", async () => {
    const client = goingClient([], { "fn-main": suspendRecord(0, "first", { n: 3 }) });
    client.getWorkflowExecution.mockResolvedValue({
      execution: {
        status: WorkflowExecution_Status.FAILED,
        jobExecutions: [
          jobRow("main", "main", WorkflowJobExecution_Status.FAILED),
          childRow("first", "main", 0, WorkflowJobExecution_Status.FAILED),
        ],
      },
    });

    const { outcome } = await follow(client);

    expect(outcome).toMatchObject({ jobExecutions: [{ id: "main" }, { arg: '{"n":3}' }] });
  });

  test("keeps the logs of a suspended job while it runs again", async () => {
    const client = goingClient(
      [
        [jobRow("main", "main", WorkflowJobExecution_Status.SUSPEND)],
        [jobRow("main", "main", WorkflowJobExecution_Status.RUNNING)],
      ],
      {},
    );

    const { polls } = await follow(client);

    expect(polls[1]).toMatchObject([{ logs: "log fn-main" }]);
  });

  test("keeps in the finished run what it read of a job it cannot read again", async () => {
    const rows = [childRow("a", "main", 0, WorkflowJobExecution_Status.SUCCESS)];
    const client = goingClient([rows], { "fn-a": "1" });
    client.getWorkflowExecution.mockResolvedValue({
      execution: {
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: [jobRow("main", "main", WorkflowJobExecution_Status.SUCCESS), ...rows],
      },
    });
    let reads = 0;
    client.getFunctionExecution.mockImplementation(async (request) => {
      const id = (request as { executionId: string }).executionId;
      if (id === "fn-a" && ++reads > 1) throw new ConnectError("denied", Code.PermissionDenied);
      return { execution: { logEntries: [{ message: `log ${id}` }], result: "1" } };
    });

    const { outcome } = await follow(client);

    expect(outcome).toMatchObject({ jobExecutions: [{}, { logs: "log fn-a", result: "1" }] });
  });

  test("leaves a failed read for the next poll without retrying it", async () => {
    const client = goingClient([[jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)]], {
      "fn-a": "1",
    });
    client.getFunctionExecution.mockRejectedValueOnce(new ConnectError("busy", Code.Unavailable));

    const { polls } = await follow(client);

    expect(polls[0][0]).not.toHaveProperty("result");
  });

  test("reads a job when an odd number of milliseconds is left of the wait", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    const client = goingClient([[jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)]], {
      "fn-a": "1",
    });
    const onActive = vi.fn();

    await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1001,
      readLiveJobs: true,
      onActive,
    });

    clock.mockRestore();
    expect(onActive.mock.calls[0]?.[0]).toMatchObject([{ result: "1" }]);
  });

  test("checks the run again after a read, however long the poll pause is", async () => {
    const client = goingClient([[jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)]], {});
    client.getFunctionExecution.mockImplementationOnce(
      async (_request, options) => await neverAnswers(options?.signal),
    );

    await client.getWorkflowExecution({});
    const finished = await client.getWorkflowExecution({});
    client.getWorkflowExecution.mockReset();
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: {
        status: WorkflowExecution_Status.RUNNING,
        jobExecutions: [jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)],
      },
    });
    // A status check takes time, so the one after the pause must be left some.
    client.getWorkflowExecution.mockImplementation(
      async (_request, options) => await delay(50, finished, { signal: options?.signal }),
    );

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 600,
      timeoutMs: 1000,
      readLiveJobs: true,
      onActive: () => {},
    });

    expect(outcome).toMatchObject({ state: "finished" });
  });

  test("takes no argument from what a successful job returned", async () => {
    const rows = [
      jobRow("main", "main", WorkflowJobExecution_Status.SUCCESS),
      childRow("first", "main", 0, WorkflowJobExecution_Status.SUCCESS),
    ];
    const client = goingClient([rows], { "fn-main": suspendRecord(0, "first", { n: 3 }) });
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: { status: WorkflowExecution_Status.RUNNING, jobExecutions: rows },
    });
    client.getWorkflowExecution.mockResolvedValue({
      execution: { status: WorkflowExecution_Status.SUCCESS, jobExecutions: rows },
    });

    const { outcome, polls } = await follow(client);

    expect(polls[0][1]).not.toHaveProperty("arg");
    expect(outcome).not.toHaveProperty("jobExecutions.1.arg");
  });

  test.each([
    ["fails", new ConnectError("denied", Code.PermissionDenied)],
    ["finds nothing", new ConnectError("gone", Code.NotFound)],
  ])("reports the run from what it read when the last read of its job %s", async (_, error) => {
    const rows = [jobRow("main", "main", WorkflowJobExecution_Status.SUCCESS)];
    const client = goingClient([rows], { "fn-main": '"done"' });
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: { status: WorkflowExecution_Status.RUNNING, jobExecutions: rows },
    });
    client.getWorkflowExecution.mockResolvedValue({
      execution: { status: WorkflowExecution_Status.SUCCESS, jobExecutions: rows },
    });
    let reads = 0;
    client.getFunctionExecution.mockImplementation(async () => {
      if (++reads > 1) throw error;
      return { execution: { logEntries: [{ message: "log main" }], result: '"done"' } };
    });

    const { outcome } = await follow(client);

    expect(outcome).toMatchObject({
      state: "finished",
      result: { success: true, logs: "log main", result: '"done"' },
      jobExecutions: [{ logs: "log main", result: '"done"' }],
    });
  });

  test.each([
    ["fails", new ConnectError("denied", Code.PermissionDenied)],
    ["finds nothing", new ConnectError("gone", Code.NotFound)],
  ])("reports a removed run from what it read when reading its job %s", async (_, error) => {
    const rows = [jobRow("main", "main", WorkflowJobExecution_Status.SUCCESS)];
    const client = goingClient([rows], {});
    client.getWorkflowExecution.mockReset();
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: { status: WorkflowExecution_Status.RUNNING, jobExecutions: rows },
    });
    client.getWorkflowExecution.mockRejectedValue(new ConnectError("removed", Code.NotFound));
    client.getFunctionExecution.mockReset();
    client.getFunctionExecution.mockResolvedValueOnce({
      execution: {
        status: FunctionExecution_Status.SUCCESS,
        logEntries: [{ message: "log main" }],
        result: '"done"',
      },
    });
    client.getFunctionExecution.mockRejectedValue(error);

    const { outcome } = await follow(client);

    expect(outcome).toMatchObject({
      state: "finished",
      result: { success: true, logs: "log main", result: '"done"' },
    });
  });

  test("stops waiting for a read that takes most of the remaining wait", async () => {
    const client = goingClient([[jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)]], {});
    client.getFunctionExecution.mockImplementationOnce(
      async (_request, options) => await neverAnswers(options?.signal),
    );

    const { outcome, polls } = await follow(client);

    expect(outcome).toMatchObject({ state: "finished" });
    expect(polls[0][0]).not.toHaveProperty("logs");
  });

  test("reads no job while the run is going unless asked to", async () => {
    const client = goingClient([[jobRow("a", "a", WorkflowJobExecution_Status.SUCCESS)]], {
      "fn-a": "1",
    });

    const { polls } = await follow(client, false);

    expect(polls[0][0]).not.toHaveProperty("result");
  });
});

describe("startWorkflowRun with a signal that aborts while registering", () => {
  test("does not start the workflow and removes what it created", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.createFunctionRegistry.mockImplementationOnce(async () => {
      controller.abort(reason);
      return {};
    });

    await expect(
      startWorkflowRun({
        client,
        workspaceId: "ws",
        profile: undefined,
        runId,
        mainJobName: "main",
        jobs: [{ jobName: "main", code: "" }],
        description: "d",
        invoker,
        arg: undefined,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws" }),
      expect.anything(),
    );
  });
  const startTwoJobs = (client: ReturnType<typeof createClient>, signal: AbortSignal) =>
    startWorkflowRun({
      client,
      workspaceId: "ws",
      profile: undefined,
      runId,
      mainJobName: "main",
      jobs: [
        { jobName: "main", code: "" },
        { jobName: "leaf", code: "" },
      ],
      description: "d",
      invoker,
      arg: undefined,
      signal,
    });

  test("cuts off a machine user check that never answers", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.getAuthMachineUser.mockImplementationOnce(async (_request, options) => {
      queueMicrotask(() => controller.abort(reason));
      return await neverAnswers(options?.signal);
    });

    await expect(startTwoJobs(client, controller.signal)).rejects.toBe(reason);
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
  });

  test("registers no further job", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.createFunctionRegistry.mockImplementationOnce(async () => {
      controller.abort(reason);
      return {};
    });

    await expect(startTwoJobs(client, controller.signal)).rejects.toBe(reason);
    expect(client.createFunctionRegistry).toHaveBeenCalledOnce();
  });
});

describe("startWorkflowRun with a signal that aborts around the start request", () => {
  const start = (client: ReturnType<typeof createClient>, signal: AbortSignal) =>
    startWorkflowRun({
      client: markGated(client),
      workspaceId: "ws",
      profile: undefined,
      runId,
      mainJobName: "main",
      jobs: [{ jobName: "main", code: "" }],
      description: "d",
      invoker,
      arg: undefined,
      signal,
    });

  test("keeps the start request from being sent while it waits, and removes what it created", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    let sent = false;
    client.startWorkflow.mockImplementationOnce(async (_request, options) => {
      controller.abort(reason);
      options?.contextValues?.get(sendGate)!();
      sent = true;
      return { executionId: "exec-1" };
    });
    await expect(start(client, controller.signal)).rejects.toBe(reason);

    expect(sent).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(client.deleteWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws" }),
      expect.anything(),
    );
    expect(client.deleteFunctionRegistry).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws" }),
      expect.anything(),
    );
  });

  test("does not send the start when it aborts while the workflow is created", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.createWorkflow.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { workflow: { id: "wf-1" } };
    });
    vi.mocked(logger.warn).mockClear();

    await expect(start(client, controller.signal)).rejects.toBe(reason);

    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(client.deleteWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws" }),
      expect.anything(),
    );
    expect(client.deleteFunctionRegistry).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws" }),
      expect.anything(),
    );
  });

  test("leaves a function whose upload was not sent out of the rollback", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.createFunctionRegistry.mockImplementation(async (_request, options) => {
      options?.contextValues?.get(sendGate)!();
      controller.abort(reason);
      return {};
    });

    await expect(
      startWorkflowRun({
        client: markGated(client),
        workspaceId: "ws",
        profile: undefined,
        runId,
        mainJobName: "main",
        jobs: [
          { jobName: "main", code: "" },
          { jobName: "leaf", code: "" },
        ],
        description: "d",
        invoker,
        arg: undefined,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);

    expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
  });

  test("returns the started run when it aborts after the start request was sent", async () => {
    const client = createClient();
    const controller = new AbortController();
    client.startWorkflow.mockImplementationOnce(async (_request, options) => {
      options?.contextValues?.get(sendGate)!();
      controller.abort(new Error("stop"));
      return { executionId: "exec-1" };
    });

    await expect(start(client, controller.signal)).resolves.toMatchObject({
      executionId: "exec-1",
    });
  });
});

describe("awaitWorkflowRun following a run", () => {
  const params = (client: ReturnType<typeof createClient>) => ({
    client,
    workspaceId: "ws",
    signal: undefined,
    profile: undefined,
    started,
    pollInterval: 1,
    timeoutMs: 1000,
  });

  test("hands over the job executions of each poll that finds the run going", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: {
        status: WorkflowExecution_Status.RUNNING,
        jobExecutions: [
          {
            id: "job-1",
            executionId: "fn-1",
            status: WorkflowJobExecution_Status.RUNNING,
            kind: { case: "jobFunction" as const, value: { name: "job" } },
          },
        ],
      },
    });
    const onActive = vi.fn();

    await awaitWorkflowRun({ ...params(client), onActive });

    expect(onActive).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: "job-1", executionId: "fn-1", status: "RUNNING" }),
    ]);
  });

  test("returns each job execution with its logs and result", async () => {
    const client = createClient();

    const outcome = await awaitWorkflowRun(params(client));

    expect(outcome).toMatchObject({
      jobExecutions: [{ logs: "hello", result: '{"ok":true}' }],
    });
  });

  test("names the job each execution of a finished run ran", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValue({
      execution: {
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: [
          {
            id: "job-1",
            executionId: "fn-1",
            kind: { case: "jobFunction" as const, value: { name: "job" } },
          },
        ],
      },
    });

    const outcome = await awaitWorkflowRun({
      ...params(client),
      started: { ...started, jobNames: { job: "greet" } },
    });

    expect(outcome).toMatchObject({ jobExecutions: [{ jobName: "greet" }] });
  });

  test.each([
    { kind: "a job that returned nothing", result: "" },
    {
      kind: "a job suspended for a job it started",
      result: '{"arg":{},"arg_hash":"h","call_index":0,"job_name":"child"}',
    },
  ])("leaves out the result of $kind", async ({ result }) => {
    const client = createClient();
    client.getFunctionExecution.mockResolvedValue({
      execution: { status: FunctionExecution_Status.SUCCESS, logEntries: [], result },
    });

    const outcome = await awaitWorkflowRun(params(client));

    expect(outcome).toMatchObject({ state: "finished" });
    const jobs = outcome.state === "finished" ? outcome.jobExecutions : [];
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).not.toHaveProperty("result");
  });

  test("keeps the result of a succeeded job shaped like a suspended call record", async () => {
    const result = '{"arg_hash":"x","call_index":1,"job_name":"y","total":3}';
    const client = createClient({ jobStatus: WorkflowJobExecution_Status.SUCCESS, result });

    const outcome = await awaitWorkflowRun(params(client));

    const jobs = outcome.state === "finished" ? outcome.jobExecutions : [];
    expect(jobs[0]).toMatchObject({ result });
  });

  test("rejects with the signal's reason when it aborts while the run is going", async () => {
    const client = createClient({ status: WorkflowExecution_Status.RUNNING });
    const controller = new AbortController();
    const reason = new Error("stop");

    await expect(
      awaitWorkflowRun({
        ...params(client),
        signal: controller.signal,
        onActive: () => controller.abort(reason),
      }),
    ).rejects.toBe(reason);
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("rejects with a reason that carries the wait timeout code instead of timing out", async () => {
    const client = createClient({ status: WorkflowExecution_Status.RUNNING });
    const controller = new AbortController();
    const reason = CLIError({ code: "WORKFLOW_POLL_DEADLINE_EXCEEDED", message: "stop" });

    await expect(
      awaitWorkflowRun({
        ...params(client),
        signal: controller.signal,
        onActive: () => controller.abort(reason),
      }),
    ).rejects.toBe(reason);
  });

  test("cuts off a read of the result that never answers when it aborts", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.getFunctionExecution.mockImplementation(async (_request, options) => {
      queueMicrotask(() => controller.abort(reason));
      return await neverAnswers(options?.signal);
    });

    await expect(awaitWorkflowRun({ ...params(client), signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("leaves out the logs and result of a job that could not be read", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValue({
      execution: {
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: ["fn-main", "fn-child"].map((executionId, depth) => ({
          id: `job-${depth}`,
          executionId,
          kind: { case: "jobFunction" as const, value: { name: "job" } },
          position: { depth, parentWorkflowJobExecutionId: depth === 0 ? "" : "job-0" },
        })),
      },
    });
    client.getFunctionExecution.mockImplementation(async (request) => {
      if ((request as { executionId: string }).executionId === "fn-child") {
        throw new ConnectError("denied", Code.PermissionDenied);
      }
      return {
        execution: { status: FunctionExecution_Status.SUCCESS, logEntries: [], result: "1" },
      };
    });
    vi.mocked(logger.warn).mockClear();

    const outcome = await awaitWorkflowRun(params(client));

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not fetch logs for function execution 'fn-child'"),
    );
    const jobs = outcome.state === "finished" ? outcome.jobExecutions : [];
    expect(jobs.map((job) => [job.logs, job.result])).toEqual([
      ["", "1"],
      [undefined, undefined],
    ]);
  });

  test("does not warn about a job that has no function execution to read", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValue({
      execution: {
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: ["fn-main", "fn-child"].map((executionId, depth) => ({
          id: `job-${depth}`,
          executionId,
          kind: { case: "jobFunction" as const, value: { name: "job" } },
          position: { depth, parentWorkflowJobExecutionId: depth === 0 ? "" : "job-0" },
        })),
      },
    });
    client.getFunctionExecution.mockImplementation(async (request) => {
      if ((request as { executionId: string }).executionId === "fn-child") {
        throw new ConnectError("denied", Code.NotFound);
      }
      return {
        execution: { status: FunctionExecution_Status.SUCCESS, logEntries: [], result: "1" },
      };
    });
    vi.mocked(logger.warn).mockClear();

    const outcome = await awaitWorkflowRun(params(client));

    expect(logger.warn).not.toHaveBeenCalled();
    const jobs = outcome.state === "finished" ? outcome.jobExecutions : [];
    expect(jobs.map((job) => [job.logs, job.result])).toEqual([
      ["", "1"],
      [undefined, undefined],
    ]);
  });

  test("rejects with the signal's reason when it aborts while following a removed workflow", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.getWorkflowExecution
      .mockResolvedValueOnce({
        execution: {
          status: WorkflowExecution_Status.RUNNING,
          jobExecutions: [
            {
              executionId: "fn-main",
              kind: { case: "jobFunction" as const, value: { name: "job" } },
              position: { depth: 0, parentWorkflowJobExecutionId: "" },
            },
          ],
        },
      })
      .mockRejectedValue(new ConnectError("gone", Code.NotFound));
    client.getFunctionExecution.mockImplementation(async () => {
      controller.abort(reason);
      return { execution: { status: FunctionExecution_Status.RUNNING } };
    });

    await expect(awaitWorkflowRun({ ...params(client), signal: controller.signal })).rejects.toBe(
      reason,
    );
  });

  test("rejects with the signal's reason when it aborts while the last read of a removed workflow's job returns", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.getWorkflowExecution
      .mockResolvedValueOnce({
        execution: {
          status: WorkflowExecution_Status.RUNNING,
          jobExecutions: [
            {
              executionId: "fn-main",
              kind: { case: "jobFunction" as const, value: { name: "job" } },
              position: { depth: 0, parentWorkflowJobExecutionId: "" },
            },
          ],
        },
      })
      .mockRejectedValue(new ConnectError("gone", Code.NotFound));
    client.getFunctionExecution.mockImplementation(async () => {
      controller.abort(reason);
      return {
        execution: { status: FunctionExecution_Status.SUCCESS, logEntries: [], result: "1" },
      };
    });

    await expect(awaitWorkflowRun({ ...params(client), signal: controller.signal })).rejects.toBe(
      reason,
    );
  });
});

describe("awaitWorkflowRun with a signal that aborts after the result was read", () => {
  test("removes the resources and returns the result without a warning", async () => {
    const client = createClient();
    const controller = new AbortController();
    client.deleteWorkflow.mockImplementationOnce(async () => {
      controller.abort(new Error("stop"));
      return {};
    });

    const { value: outcome, warnings } = await collectWarnings(() =>
      awaitWorkflowRun({
        client,
        workspaceId: "ws",
        profile: undefined,
        started,
        pollInterval: 1,
        timeoutMs: 1000,
        signal: controller.signal,
      }),
    );

    expect(outcome).toMatchObject({ state: "finished", result: { success: true } });
    expect(warnings).toEqual([]);
    expect(client.deleteFunctionRegistry).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws" }),
      expect.anything(),
    );
  });
});

describe("awaitWorkflowRun with a signal that aborts while the job cannot be read", () => {
  test("rejects with the reason instead of reporting the outcome as unavailable", async () => {
    const client = createClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    client.getFunctionExecution.mockImplementation(async () => {
      controller.abort(reason);
      return {};
    });

    await expect(
      awaitWorkflowRun({
        client,
        workspaceId: "ws",
        profile: undefined,
        started,
        pollInterval: 1,
        timeoutMs: 1000,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
  });
});

describe("awaitWorkflowRun when removing the resources is slow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(logger.warn).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function startWaiting(client: ReturnType<typeof createClient>) {
    let outcome: CollectedWarnings<WorkflowRunOutcome> | undefined;
    void collectWarnings(() =>
      awaitWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        started,
        pollInterval: 1,
        timeoutMs: 60_000,
        profile: "staging",
      }),
    ).then((settled) => {
      outcome = settled;
    });
    return Object.assign(() => outcome?.value, { warnings: () => outcome?.warnings });
  }

  test("reports the result once a removal gets no answer within 30 seconds, and warns once about it and the removals it skipped", async () => {
    const client = createClient();
    client.deleteWorkflowJobFunction.mockImplementation(
      (_request, options) =>
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new ConnectError("canceled", Code.Canceled)),
          );
        }),
    );
    const outcome = startWaiting(client);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome()).toMatchObject({ state: "finished", result: { success: true } });
    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    const message =
      `The temporary workflow run job function '${mainFunctionName}' ` +
      `and function '${mainFunctionName}' may remain. ` +
      "`tailor workflow prune --workspace-id=ws --profile=staging` retries the removal once the run has finished. " +
      `Reason: the removal of the job function '${mainFunctionName}' got no answer within 30 seconds.`;
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[message]]);
    expect(outcome.warnings()).toEqual([
      {
        type: "temporaryResourcesRemain",
        message,
        context: {
          subject: "workflow run",
          resources: [
            { kind: "job function", name: mainFunctionName },
            { kind: "function", name: mainFunctionName },
          ],
        },
      },
    ]);
  });

  test("leaves no timer running once the removals answer, so the process can exit", async () => {
    const outcome = startWaiting(createClient());
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome()).toMatchObject({ state: "finished" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("removes every resource when each removal answers within 30 seconds, however long they take together", async () => {
    const client = createClient();
    const answerAfter20Seconds = () =>
      new Promise<Record<string, never>>((resolve) => setTimeout(() => resolve({}), 20_000));
    client.deleteWorkflow.mockImplementation(answerAfter20Seconds);
    client.deleteWorkflowJobFunction.mockImplementation(answerAfter20Seconds);
    client.deleteFunctionRegistry.mockImplementation(answerAfter20Seconds);
    const outcome = startWaiting(client);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(outcome()).toMatchObject({ state: "finished", result: { success: true } });
    expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("awaitWorkflowRun when the result of a finished run cannot be read", () => {
  test("reports that the outcome is unavailable when the read never answers, and keeps the resources", async () => {
    freezeDate();
    const client = createClient();
    client.getFunctionExecution.mockImplementation((_request, options) =>
      neverAnswers(options?.signal),
    );

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 5,
      timeoutMs: 1000,
      outcomeTimeoutMs: 40,
    });

    expect(outcome).toMatchObject({
      state: "outcomeUnavailable",
      reason: expect.stringContaining("did not finish in time"),
    });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("reports the read as timed out, without a negative wait, when a transient failure lands past the deadline", async () => {
    freezeDate();
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on("warning", onWarning);
    onTestFinished(() => {
      process.off("warning", onWarning);
    });
    const client = createClient();
    client.getFunctionExecution.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 1000);
      throw new ConnectError("down", Code.Unavailable);
    });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 5,
      timeoutMs: 1000,
      outcomeTimeoutMs: 40,
    });

    expect(outcome).toMatchObject({
      state: "outcomeUnavailable",
      reason: expect.stringContaining("did not finish in time"),
    });
    expect(client.getFunctionExecution).toHaveBeenCalledOnce();
    expect(warnings).toEqual([]);
  });

  test("reports it as unavailable, not as an error, when every read fails transiently", async () => {
    const client = createClient();
    client.getFunctionExecution.mockRejectedValue(new ConnectError("down", Code.Unavailable));

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
      outcomeTimeoutMs: 1000,
    });

    expect(outcome.state).toBe("outcomeUnavailable");
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });
});

describe("awaitWorkflowRun when a succeeded run has no readable job result", () => {
  test("keeps the resources and reports the outcome as unavailable, not as a failure", async () => {
    const client = createClient();
    client.getFunctionExecution.mockRejectedValue(new ConnectError("gone", Code.NotFound));

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome.state).toBe("outcomeUnavailable");
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("does the same when the finished execution lists no job execution at all", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValue({
      execution: { status: WorkflowExecution_Status.SUCCESS, jobExecutions: [] },
    });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome.state).toBe("outcomeUnavailable");
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("still treats a failed run as finished and removes its resources", async () => {
    const client = createClient({ status: WorkflowExecution_Status.FAILED });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome.state).toBe("finished");
    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
  });
});

describe("awaitWorkflowRun when a sweep removes the workflow while it waits", () => {
  const running = {
    execution: {
      status: WorkflowExecution_Status.RUNNING,
      jobExecutions: [
        {
          executionId: "fn-1",
          kind: { case: "jobFunction" as const, value: { name: "job" } },
          position: { depth: 0, parentWorkflowJobExecutionId: "" },
        },
      ],
    },
  };
  const gone = new ConnectError("workflow not found", Code.NotFound);

  test("reads the result from the job's own execution, which outlives the workflow", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValueOnce(running).mockRejectedValue(gone);
    client.getFunctionExecution.mockResolvedValue({
      execution: {
        status: FunctionExecution_Status.SUCCESS,
        logEntries: [{ message: "hello" }],
        result: '{"ok":true}',
      },
    });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toEqual({
      state: "finished",
      result: { success: true, logs: "hello", result: '{"ok":true}' },
      jobExecutions: expect.any(Array),
    });
  });

  test("follows the main job rather than a job it started when the workflow is removed", async () => {
    const client = createClient();
    client.getWorkflowExecution
      .mockResolvedValueOnce({
        execution: {
          status: WorkflowExecution_Status.RUNNING,
          jobExecutions: [
            {
              executionId: "fn-main",
              kind: { case: "jobFunction", value: { name: "job" } },
              position: { depth: 0, parentWorkflowJobExecutionId: "" },
            },
            {
              executionId: "fn-child",
              kind: { case: "jobFunction", value: { name: "job" } },
              position: { depth: 1, parentWorkflowJobExecutionId: "job-main" },
            },
          ],
        },
      })
      .mockRejectedValue(gone);
    client.getFunctionExecution.mockImplementation(async (request) => ({
      execution: {
        status: FunctionExecution_Status.SUCCESS,
        logEntries: [],
        result:
          (request as { executionId: string } | undefined)?.executionId === "fn-main"
            ? '"main"'
            : '"child"',
      },
    }));

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toEqual({
      state: "finished",
      result: { success: true, logs: "", result: '"main"' },
      jobExecutions: expect.any(Array),
    });
  });

  describe("when the main job was suspended waiting for a job it started", () => {
    const withMain = (status: WorkflowJobExecution_Status) => ({
      execution: {
        status: WorkflowExecution_Status.RUNNING,
        jobExecutions: [
          {
            executionId: "fn-suspended",
            status,
            kind: { case: "jobFunction" as const, value: { name: "job" } },
            position: { depth: 0, parentWorkflowJobExecutionId: "" },
          },
        ],
      },
    });
    const callRecord = '{"arg":{},"arg_hash":"abc","call_index":0,"job_name":"child"}';

    test("does not follow the suspended call, whose result is only a record of it", async () => {
      const client = createClient();
      client.getWorkflowExecution
        .mockResolvedValueOnce(withMain(WorkflowJobExecution_Status.SUSPEND))
        .mockRejectedValue(gone);

      const outcome = await awaitWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        started,
        pollInterval: 1,
        timeoutMs: 1000,
      });

      expect(outcome).toMatchObject({ state: "outcomeUnavailable", workflowRemoved: true });
      expect(client.getFunctionExecution).not.toHaveBeenCalled();
    });

    test("does not report a call record as the result when the job it follows had suspended by then", async () => {
      const client = createClient();
      client.getWorkflowExecution
        .mockResolvedValueOnce(withMain(WorkflowJobExecution_Status.RUNNING))
        .mockRejectedValue(gone);
      client.getFunctionExecution.mockResolvedValue({
        execution: {
          status: FunctionExecution_Status.SUCCESS,
          logEntries: [],
          result: callRecord,
        },
      });

      const outcome = await awaitWorkflowRun({
        client,
        workspaceId: "ws",
        signal: undefined,
        profile: undefined,
        started,
        pollInterval: 1,
        timeoutMs: 1000,
      });

      expect(outcome).toMatchObject({ state: "outcomeUnavailable", workflowRemoved: true });
    });
  });

  test("reports a job that failed as a failed script", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValueOnce(running).mockRejectedValue(gone);
    client.getFunctionExecution.mockResolvedValue({
      execution: {
        status: FunctionExecution_Status.FAILED,
        logEntries: [],
        result: "",
        error: { message: "boom" },
      },
    });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toEqual({
      state: "finished",
      result: { success: false, logs: "", result: "", error: "boom" },
      jobExecutions: expect.any(Array),
    });
  });

  test("reports the outcome as unavailable when the job's execution was never seen", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockRejectedValue(gone);

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toMatchObject({ state: "outcomeUnavailable", workflowRemoved: true });
  });

  test("keeps reading the job's execution until it ends when the workflow is removed mid-run", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValueOnce(running).mockRejectedValue(gone);
    client.getFunctionExecution
      .mockResolvedValueOnce({
        execution: { status: FunctionExecution_Status.RUNNING, logEntries: [], result: "" },
      })
      .mockResolvedValue({
        execution: {
          status: FunctionExecution_Status.SUCCESS,
          logEntries: [{ message: "done" }],
          result: '{"ok":true}',
        },
      });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toEqual({
      state: "finished",
      result: { success: true, logs: "done", result: '{"ok":true}' },
      jobExecutions: expect.any(Array),
    });
  });

  test("stops at the deadline when the lookup of the job's execution never answers", async () => {
    freezeDate();
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValueOnce(running).mockRejectedValue(gone);
    client.getFunctionExecution.mockImplementation((_request, options) =>
      neverAnswers(options?.signal),
    );

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 5,
      timeoutMs: 40,
    });

    expect(outcome).toMatchObject({
      state: "outcomeUnavailable",
      reason: "reading the job of the run did not finish in time",
      workflowRemoved: true,
    });
  });

  test("reports the outcome as unavailable, saying the workflow is gone, when the job outlasts the wait", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockResolvedValueOnce(running).mockRejectedValue(gone);
    client.getFunctionExecution.mockResolvedValue({
      execution: { status: FunctionExecution_Status.RUNNING, logEntries: [], result: "" },
    });

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 1,
      timeoutMs: 1000,
    });

    expect(outcome).toMatchObject({ state: "outcomeUnavailable", workflowRemoved: true });
  });
});

describe("awaitWorkflowRun deadline", () => {
  test("stops waiting at the deadline even when every poll fails transiently", async () => {
    const client = createClient();
    client.getWorkflowExecution.mockRejectedValue(new ConnectError("down", Code.Unavailable));

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 5,
      timeoutMs: 30,
    });

    expect(outcome).toEqual({ state: "timedOut" });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("stops waiting at the deadline when a status lookup never answers", async () => {
    freezeDate();
    const client = createClient();
    client.getWorkflowExecution.mockImplementation((_request, options) =>
      neverAnswers(options?.signal),
    );

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 5,
      timeoutMs: 40,
    });

    expect(outcome).toEqual({ state: "timedOut" });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("does not sleep a whole poll interval past the deadline", async () => {
    const client = createClient({ status: WorkflowExecution_Status.RUNNING });
    const before = Date.now();

    const outcome = await awaitWorkflowRun({
      client,
      workspaceId: "ws",
      signal: undefined,
      profile: undefined,
      started,
      pollInterval: 60_000,
      timeoutMs: 50,
    });

    expect(outcome).toEqual({ state: "timedOut" });
    expect(Date.now() - before).toBeLessThan(2000);
  });
});

interface Remote {
  /** What the resource is (default: a workflow) */
  kind?: "workflow" | "jobFunction" | "function" | undefined;
  name: string;
  labels: Record<string, string>;
  executions?: WorkflowExecution_Status[];
  /** When the platform created the resource */
  createdAt?: Date;
  /** When the executions finished */
  finishedAt?: Date;
  /** Executions started directly on the function, without a workflow */
  functionExecutions?: FunctionExecution_Status[];
}

function scriptNameOf(filter: MessageInitShape<typeof FilterSchema> | undefined): unknown {
  if (!filter) return undefined;
  if (filter.condition?.field === "script_name") return filter.condition.value?.kind?.value;
  return (filter.and ?? []).map(scriptNameOf).find((name) => name !== undefined);
}

function createSweepClient(remote: Remote[]) {
  const kindOf = (item: Remote) => item.kind ?? "workflow";
  const listed = (kind: NonNullable<Remote["kind"]>) =>
    remote
      .filter((item) => kindOf(item) === kind)
      .map((item) => ({
        id: `wf-${remote.indexOf(item)}`,
        name: item.name,
        createdAt: item.createdAt && timestampFromDate(item.createdAt),
      }));
  return mockOperatorClient({
    listWorkflows: async () => ({ workflows: listed("workflow"), nextPageToken: "" }),
    listWorkflowJobFunctions: async () => ({
      jobFunctions: listed("jobFunction"),
      nextPageToken: "",
    }),
    listFunctionRegistries: async () => ({
      functions: listed("function"),
      nextPageToken: "",
    }),
    getMetadata: async ({ trn = "" }) => ({
      metadata: { labels: remote.find((item) => trn.endsWith(`:${item.name}`))?.labels ?? {} },
    }),
    listWorkflowExecutions: async ({ workflowName, filter }) => {
      const item = remote.find((candidate) => candidate.name === workflowName);
      return {
        executions: (item?.executions ?? [])
          .map((status, index) => ({
            id: `e${index}`,
            status,
            finishedAt: item?.finishedAt && timestampFromDate(item.finishedAt),
          }))
          .filter((execution) => matchesStatusFilter(filter, execution.status)),
        nextPageToken: "",
      };
    },
    listFunctionExecutions: async ({ filter }) => {
      const scriptName = scriptNameOf(filter);
      const item = remote.find(
        (candidate) => candidate.kind === "function" && candidate.name === scriptName,
      );
      return {
        executions: (item?.functionExecutions ?? [])
          .map((status, index) => ({
            id: `fe${index}`,
            scriptName: item?.name,
            status,
            finishedAt: item?.finishedAt && timestampFromDate(item.finishedAt),
          }))
          .filter((execution) => matchesStatusFilter(filter, execution.status)),
        nextPageToken: "",
      };
    },
    deleteWorkflow: async () => ({}),
    deleteWorkflowJobFunction: async () => ({}),
    deleteFunctionRegistry: async () => ({}),
  });
}

describe("reclaimWorkflowRuns", () => {
  const old = new Date(now.getTime() + 60 * 60 * 1000);
  const run = (id: string) => workflowRunLabels({ runId: id });

  test("removes the resources of runs that finished", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
      { kind: "function", name: `tmp-run-${runId}-main`, labels: run(runId) },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow.mock.calls[0]?.[0].workflowId).toBe("wf-0");
    expect(client.deleteFunctionRegistry).toHaveBeenCalledWith(
      { workspaceId: "ws", name: `tmp-run-${runId}-main` },
      { signal: expect.any(AbortSignal) },
    );
  });

  test("keeps a run that is still executing", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.RUNNING],
      },
    ]);
    const { deferred } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(deferred).toEqual([]);
  });

  test("keeps a run whose active execution is beyond the first page of executions", async () => {
    const client = createSweepClient([
      { name: `tmp-run-${runId}`, labels: run(runId), executions: [] },
    ]);
    client.listWorkflowExecutions.mockImplementation(async ({ pageToken }) =>
      pageToken
        ? {
            executions: [{ id: "old", status: WorkflowExecution_Status.RUNNING }],
            nextPageToken: "",
          }
        : {
            executions: [
              {
                id: "new",
                status: WorkflowExecution_Status.SUCCESS,
                finishedAt: timestampFromDate(now),
              },
            ],
            nextPageToken: "page-2",
          },
    );

    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("keeps a run created moments ago that has not started yet, and says when it can be removed", async () => {
    const client = createSweepClient([
      { name: `tmp-run-${runId}`, labels: run(runId), executions: [] },
    ]);
    const { deferred } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: new Date(now.getTime() + 5000),
    });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(deferred).toEqual([
      { name: `tmp-run-${runId}`, retryAt: new Date(now.getTime() + 60_000) },
    ]);
  });

  test("removes a run that never started once it is old enough", async () => {
    const client = createSweepClient([
      { name: `tmp-run-${runId}`, labels: run(runId), executions: [] },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
  });

  describe("for a run that started its function directly, without a workflow", () => {
    const directFunction = (functionExecutions: FunctionExecution_Status[], finishedAt?: Date) =>
      createSweepClient([
        {
          kind: "function",
          name: `tmp-fn-${runId}`,
          labels: run(runId),
          functionExecutions,
          ...(finishedAt === undefined ? {} : { finishedAt }),
        },
      ]);

    test("reports a function that has not started yet as deferred, by the name of its function", async () => {
      const client = directFunction([]);
      const { deferred } = await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: new Date(now.getTime() + 5000),
        ignoreFinishedGrace: true,
      });

      expect(deferred).toEqual([
        { name: `tmp-fn-${runId}`, retryAt: new Date(now.getTime() + 60_000) },
      ]);
    });

    test("keeps the function while its execution is still running", async () => {
      const client = directFunction([FunctionExecution_Status.RUNNING]);
      await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

      expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    });

    test("keeps the function while its execution is running even when `workflow prune` asks to remove finished runs at once", async () => {
      const client = directFunction([FunctionExecution_Status.RUNNING]);
      await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: old,
        ignoreFinishedGrace: true,
      });

      expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    });

    test("keeps the function of an execution that finished moments ago, so its waiter can read the outcome", async () => {
      const client = directFunction([FunctionExecution_Status.SUCCESS], old);
      await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: new Date(old.getTime() + 5000),
      });

      expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    });

    test("removes the function of an execution that finished long ago", async () => {
      const client = directFunction([FunctionExecution_Status.FAILED], now);
      await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

      expect(client.deleteFunctionRegistry).toHaveBeenCalledWith(
        { workspaceId: "ws", name: `tmp-fn-${runId}` },
        { signal: expect.any(AbortSignal) },
      );
    });

    test("reports the removed run by the name of its function", async () => {
      const client = directFunction([FunctionExecution_Status.FAILED], now);
      const { removed } = await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: old,
      });

      expect(removed).toEqual([`tmp-fn-${runId}`]);
    });

    test("removes the function of a finished execution at once when asked to", async () => {
      const client = directFunction([FunctionExecution_Status.SUCCESS], old);
      await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: new Date(old.getTime() + 5000),
        ignoreFinishedGrace: true,
      });

      expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
    });
  });

  test("removes a finished workflow run whose job function stays suspended after it started another job", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
      {
        kind: "function",
        name: `tmp-run-${runId}-main`,
        labels: run(runId),
        functionExecutions: [FunctionExecution_Status.SUSPEND],
      },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
  });

  test("leaves workflows that are not runs alone", async () => {
    const client = createSweepClient([
      {
        name: "nightly",
        labels: { "sdk-name": "app" },
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("leaves a workflow alone when its name is not the one a run gives its resources", async () => {
    const client = createSweepClient([
      { name: "orders", labels: run(runId), executions: [WorkflowExecution_Status.SUCCESS] },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("leaves a workflow alone when an app owns it, whatever else it is labeled", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: { ...run(runId), "sdk-name": "app" },
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("does not report a run as removed when its removal failed", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);
    client.deleteWorkflow.mockRejectedValueOnce(new ConnectError("boom", Code.Unavailable));

    const { removed } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(removed).toEqual([]);
  });

  test("keeps a run that finished moments ago, so its waiter can read the outcome", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
        finishedAt: new Date(old.getTime() - 10_000),
      },
    ]);
    const { deferred } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(deferred).toEqual([]);
  });

  test("keeps a run for the whole window a waiter polling at the longest allowed interval may need", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
        finishedAt: new Date(old.getTime() - 3 * 60_000),
      },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("removes a run that finished long ago", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
        finishedAt: new Date(old.getTime() - 10 * 60_000),
      },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
  });

  test("removes a run that finished moments ago when asked to ignore the grace", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
        finishedAt: new Date(old.getTime() - 10_000),
      },
    ]);
    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      ignoreFinishedGrace: true,
    });

    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
  });

  test("measures the wait for a run that has not started from the workflow's creation, not the run id", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [],
        createdAt: new Date(old.getTime() - 5000),
      },
    ]);
    const { deferred } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(deferred).toEqual([
      { name: `tmp-run-${runId}`, retryAt: new Date(old.getTime() + 55_000) },
    ]);
  });

  test("reports a failed removal only to the debug output when asked to stay quiet", async () => {
    vi.mocked(logger.warn).mockClear();
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);
    client.deleteWorkflow.mockRejectedValueOnce(new ConnectError("boom", Code.Unavailable));

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      quiet: true,
    });

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining(`tmp-run-${runId}`));
  });

  test("names the workspace and profile when a labeled run cannot be removed, without --include-unlabeled", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);
    client.deleteWorkflow.mockRejectedValueOnce(new ConnectError("boom", Code.Unavailable));

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: "staging",
      now: old,
      includeUnlabeled: true,
    });

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "`tailor workflow prune --workspace-id=ws --profile=staging` retries the removal",
      ),
    );
  });

  test("reports a workflow that has no metadata yet as unlabeled and still sweeps the others", async () => {
    const other = createRunId(now, "bbbbbb");
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: run(runId),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
      {
        name: `tmp-run-${other}`,
        labels: run(other),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);
    client.getMetadata.mockRejectedValueOnce(new ConnectError("gone", Code.NotFound));

    const { removed, keptUnlabeled } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(removed).toEqual([`tmp-run-${other}`]);
    expect(keptUnlabeled).toEqual([{ kind: "workflow", name: `tmp-run-${runId}` }]);
  });

  test("reads the metadata of the listed resources at the same time, not one after another", async () => {
    const probe = createConcurrencyProbe();
    const client = createSweepClient(
      ["a", "b", "c"].map((id) => ({
        name: `tmp-run-${createRunId(now, `${id.repeat(6)}`)}`,
        labels: {},
        executions: [],
      })),
    );
    client.getMetadata.mockImplementation(async () => {
      await probe.run();
      return { metadata: { labels: {} } };
    });

    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(probe.maxInFlight()).toBeGreaterThan(1);
  });

  test("does not read the labels of resources whose name is not in the namespace of a run's", async () => {
    const client = createSweepClient([
      { name: "nightly", labels: { "sdk-name": "app" }, executions: [] },
      { kind: "jobFunction", name: "validate-order", labels: {} },
      { kind: "function", name: "workflow--validate-order", labels: {} },
    ]);
    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.getMetadata).not.toHaveBeenCalled();
  });
});

describe("reclaimWorkflowRuns across the resources of a run", () => {
  const old = new Date(now.getTime() + 60 * 60 * 1000);
  const run = (id: string) => workflowRunLabels({ runId: id });
  const name = `tmp-run-${runId}`;

  test("removes the workflow, every job function and every function of a run that registered several jobs", async () => {
    const client = createSweepClient([
      { name, labels: run(runId), executions: [WorkflowExecution_Status.SUCCESS] },
      { kind: "jobFunction", name: `${name}-parent`, labels: run(runId) },
      { kind: "jobFunction", name: `${name}-child`, labels: run(runId) },
      { kind: "function", name: `${name}-parent`, labels: run(runId) },
      { kind: "function", name: `${name}-child`, labels: run(runId) },
    ]);

    const { removed } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(removed).toEqual([name]);
    expect(client.deleteWorkflow).toHaveBeenCalledOnce();
    expect(
      client.deleteWorkflowJobFunction.mock.calls.map(([request]) => request.jobFunctionName),
    ).toEqual([`${name}-parent`, `${name}-child`]);
    expect(client.deleteFunctionRegistry.mock.calls.map(([request]) => request.name)).toEqual([
      `${name}-parent`,
      `${name}-child`,
    ]);
  });

  test("removes the labeled functions a run left after its workflow was removed", async () => {
    const client = createSweepClient([
      { kind: "jobFunction", name: `${name}-parent`, labels: run(runId) },
      { kind: "function", name: `${name}-parent`, labels: run(runId) },
    ]);

    const { removed } = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(removed).toEqual([name]);
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteWorkflowJobFunction).toHaveBeenCalledOnce();
    expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
  });

  test("defers the job function a short finished run left after its workflow was removed until a minute after its creation", async () => {
    const retryAt = new Date(old.getTime() + 40_000);
    const client = createSweepClient([
      {
        kind: "jobFunction",
        name: `${name}-main`,
        labels: run(runId),
        createdAt: new Date(old.getTime() - 20_000),
      },
    ]);

    const early = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      ignoreFinishedGrace: true,
    });

    expect(early).toMatchObject({ removed: [], deferred: [{ name, retryAt }] });
    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();

    const retried = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: retryAt,
      ignoreFinishedGrace: true,
    });

    expect(retried).toMatchObject({ removed: [name], deferred: [] });
  });

  test("keeps the functions of a run that is registering them and has no workflow yet", async () => {
    const client = createSweepClient([
      { kind: "function", name: `${name}-parent`, labels: run(runId) },
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: new Date(now.getTime() + 5000),
    });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("leaves a job function alone when its name is not one this run gives", async () => {
    const client = createSweepClient([
      { kind: "jobFunction", name: `${name}extra`, labels: run(runId) },
      { kind: "jobFunction", name: "tmp-run-other", labels: run(runId) },
    ]);

    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
  });

  test("leaves a function alone when an app owns it", async () => {
    const client = createSweepClient([
      { kind: "function", name, labels: { ...run(runId), "sdk-name": "app" } },
    ]);

    await reclaimWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });
});

describe("reclaimWorkflowRuns with resources that carry no run label", () => {
  const old = new Date(now.getTime() + 60 * 60 * 1000);
  const orphan = (kind: Remote["kind"], extra: Partial<Remote> = {}): Remote => ({
    kind,
    name: "tmp-run-r00zzz-x",
    labels: {},
    ...extra,
  });

  test("reports them and removes nothing without the flag", async () => {
    const client = createSweepClient([orphan("jobFunction"), orphan("function")]);

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(result.keptUnlabeled).toEqual([
      { kind: "job function", name: "tmp-run-r00zzz-x" },
      { kind: "function", name: "tmp-run-r00zzz-x" },
    ]);
    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("removes them with the flag, a workflow before the job functions and functions it uses", async () => {
    const order: string[] = [];
    const client = createSweepClient([
      orphan("function"),
      orphan("jobFunction"),
      orphan("workflow", { executions: [WorkflowExecution_Status.SUCCESS] }),
    ]);
    client.deleteWorkflow.mockImplementation(async () => {
      order.push("workflow");
      return {};
    });
    client.deleteWorkflowJobFunction.mockImplementation(async () => {
      order.push("job function");
      return {};
    });
    client.deleteFunctionRegistry.mockImplementation(async () => {
      order.push("function");
      return {};
    });

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(order).toEqual(["workflow", "job function", "function"]);
    expect(result.removedUnlabeled).toHaveLength(3);
    expect(result.keptUnlabeled).toEqual([]);
  });

  test("leaves one created moments ago alone, since its run may be about to label it", async () => {
    const client = createSweepClient([
      orphan("function", { createdAt: new Date(old.getTime() - 5000) }),
    ]);

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    expect(result.keptUnlabeled).toEqual([]);
  });

  test("leaves a workflow with an execution still going alone even with the flag", async () => {
    const client = createSweepClient([
      orphan("workflow", { executions: [WorkflowExecution_Status.RUNNING] }),
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
  });

  test("leaves the function of an async run that is still executing alone even with the flag", async () => {
    const client = createSweepClient([
      orphan("function", {
        name: `tmp-fn-${runId}`,
        functionExecutions: [FunctionExecution_Status.RUNNING],
      }),
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("never counts a resource an app owns as unlabeled", async () => {
    const client = createSweepClient([orphan("function", { labels: { "sdk-name": "app" } })]);

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(result.keptUnlabeled).toEqual([]);
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });
});

describe("reclaimWorkflowRuns for a workflow that is still running", () => {
  const old = new Date(now.getTime() + 60 * 60 * 1000);

  test("asks for one execution that has not finished when it sweeps an unlabeled workflow", async () => {
    const name = `tmp-run-${runId}`;
    const client = createSweepClient([
      { name, labels: {}, executions: [WorkflowExecution_Status.RUNNING] },
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.listWorkflowExecutions).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowName: name,
        pageSize: 1,
        filter: activeWorkflowExecutionFilter(),
      }),
    );
  });

  test("keeps an unlabeled function while one of its executions has not finished", async () => {
    const name = functionRunResourceName(runId);
    const client = createSweepClient([
      {
        kind: "function",
        name,
        labels: {},
        functionExecutions: [FunctionExecution_Status.RUNNING],
      },
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    expect(client.listFunctionExecutions).toHaveBeenCalledWith(
      expect.objectContaining({ pageSize: 1 }),
    );
  });

  test("removes an unlabeled function whose executions have all finished", async () => {
    const name = functionRunResourceName(runId);
    const client = createSweepClient([
      {
        kind: "function",
        name,
        labels: {},
        functionExecutions: [
          FunctionExecution_Status.SUCCESS,
          FunctionExecution_Status.FAILED,
          FunctionExecution_Status.CANCELED,
        ],
      },
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteFunctionRegistry).toHaveBeenCalledOnce();
  });

  test("keeps the functions of a run whose workflow lost its run label", async () => {
    const name = `tmp-run-${runId}`;
    const client = createSweepClient([
      { name, labels: {}, executions: [WorkflowExecution_Status.RUNNING] },
      {
        kind: "function",
        name: `${name}-main`,
        labels: workflowRunLabels({ runId }),
      },
    ]);

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    expect(result.removed).toEqual([]);
  });

  test("keeps an unlabeled job function of a running labeled workflow even with the flag", async () => {
    const name = `tmp-run-${runId}`;
    const client = createSweepClient([
      {
        name,
        labels: workflowRunLabels({ runId }),
        executions: [WorkflowExecution_Status.RUNNING],
      },
      { kind: "jobFunction", name: `${name}-main`, labels: {} },
    ]);

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
    expect(result.removedUnlabeled).toEqual([]);
  });

  test("keeps an unlabeled function of a labeled run that finished moments ago, even with the flag", async () => {
    const name = `tmp-run-${runId}`;
    const client = createSweepClient([
      {
        name,
        labels: workflowRunLabels({ runId }),
        executions: [WorkflowExecution_Status.SUCCESS],
        finishedAt: new Date(old.getTime() - 1000),
      },
      { kind: "function", name: `${name}-main`, labels: {} },
    ]);

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  describe("when a finished run's workflow has no run label", () => {
    const name = `tmp-run-${runId}`;
    const remote = (): Remote[] => [
      { name, labels: {}, executions: [WorkflowExecution_Status.SUCCESS] },
      {
        kind: "jobFunction",
        name: `${name}-main`,
        labels: workflowRunLabels({ runId }),
      },
      { kind: "function", name: `${name}-main`, labels: workflowRunLabels({ runId }) },
    ];

    test("keeps the workflow's job functions and functions along with the workflow", async () => {
      const client = createSweepClient(remote());

      const result = await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: old,
      });

      expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
      expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
      expect(client.deleteWorkflow).not.toHaveBeenCalled();
      expect(result.removed).toEqual([]);
      expect(result.keptUnlabeled).toEqual([{ kind: "workflow", name }]);
    });

    test("removes the workflow together with its job functions and functions when asked", async () => {
      const client = createSweepClient(remote());

      const result = await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: undefined,
        now: old,
        includeUnlabeled: true,
      });

      expect(client.deleteWorkflow).toHaveBeenCalledTimes(1);
      expect(client.deleteWorkflowJobFunction).toHaveBeenCalledTimes(1);
      expect(client.deleteFunctionRegistry).toHaveBeenCalledTimes(1);
      expect(result.removed).toEqual([name]);
      expect(result.removedUnlabeled).toEqual([{ kind: "workflow", name }]);
    });

    test("suggests pruning with --include-unlabeled when the workflow cannot be removed", async () => {
      const client = createSweepClient(remote());
      client.deleteWorkflow.mockRejectedValueOnce(new ConnectError("boom", Code.Unavailable));

      await reclaimWorkflowRuns({
        client,
        workspaceId: "ws",
        profile: "staging",
        now: old,
        includeUnlabeled: true,
      });

      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          "`tailor workflow prune --include-unlabeled --workspace-id=ws --profile=staging` retries the removal",
        ),
      );
    });
  });

  test("suggests pruning with --include-unlabeled when an unlabeled resource cannot be removed", async () => {
    const client = createSweepClient([
      { kind: "function", name: "tmp-run-r00aaa-other", labels: {} },
    ]);
    client.deleteFunctionRegistry.mockRejectedValueOnce(new ConnectError("boom", Code.Unavailable));

    await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: "staging",
      now: old,
      includeUnlabeled: true,
    });

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "`tailor workflow prune --include-unlabeled --workspace-id=ws --profile=staging` retries the removal",
      ),
    );
  });

  test("keeps the job functions and functions of an unlabeled running workflow even with the flag", async () => {
    const client = createSweepClient([
      { name: "tmp-run-r00zzz", labels: {}, executions: [WorkflowExecution_Status.RUNNING] },
      { kind: "jobFunction", name: "tmp-run-r00zzz-main", labels: {} },
      { kind: "function", name: "tmp-run-r00zzz-main", labels: {} },
      { kind: "function", name: "tmp-run-r00aaa-other", labels: {} },
    ]);

    const result = await reclaimWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
      includeUnlabeled: true,
    });

    expect(client.deleteWorkflowJobFunction).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry.mock.calls).toEqual([
      [{ workspaceId: "ws", name: "tmp-run-r00aaa-other" }, { signal: expect.any(AbortSignal) }],
    ]);
    expect(result.removedUnlabeled).toEqual([{ kind: "function", name: "tmp-run-r00aaa-other" }]);
  });
});

describe("reclaimFinishedWorkflowRuns", () => {
  const old = new Date(now.getTime() + 60 * 60 * 1000);

  test("removes finished runs and reports how many", async () => {
    const client = createSweepClient([
      {
        name: `tmp-run-${runId}`,
        labels: workflowRunLabels({ runId }),
        executions: [WorkflowExecution_Status.SUCCESS],
      },
    ]);

    const swept = await reclaimFinishedWorkflowRuns({
      client,
      workspaceId: "ws",
      profile: undefined,
      now: old,
    });

    expect(swept?.removed).toEqual([`tmp-run-${runId}`]);
  });

  test("does not fail the caller when the sweep itself fails", async () => {
    const client = createSweepClient([]);
    client.listWorkflows.mockRejectedValueOnce(new ConnectError("down", Code.Unavailable));

    await expect(
      reclaimFinishedWorkflowRuns({ client, workspaceId: "ws", profile: undefined, now: old }),
    ).resolves.toBeUndefined();
  });
});

describe("workflowRunHints", () => {
  test("names the workspace and profile the run used in both recovery commands", () => {
    const hints = workflowRunHints({
      executionId: "exec-1",
      workspaceId: "ws-1",
      profile: "staging",
    });

    expect(hints.inspect).toContain("tailor workflow executions exec-1");
    expect(hints.inspect).toContain("--logs");
    expect(hints.inspect).toContain("ws-1");
    expect(hints.inspect).toContain("staging");
    expect(hints.prune).toContain("tailor workflow prune");
    expect(hints.prune).toContain("ws-1");
    expect(hints.prune).toContain("staging");
  });
});

describe("assertWaitTimeout", () => {
  test("accepts the longest wait a timer can count", () => {
    expect(() => assertWaitTimeout(2_147_483_647)).not.toThrow();
  });

  test("accepts a wait without a limit", () => {
    expect(() => assertWaitTimeout(Number.POSITIVE_INFINITY)).not.toThrow();
  });

  test("refuses a wait the timer would end at once, with a code of its own", () => {
    expect(() => assertWaitTimeout(2_147_483_648)).toThrow(
      expect.objectContaining({
        code: "WORKFLOW_RUN_TIMEOUT_TOO_LONG",
        message: "--timeout must not exceed 2147483647 ms (about 24 days).",
        suggestion: "Use a shorter --timeout (`timeoutMs`), or omit it to wait without a limit.",
      }),
    );
  });
});

describe("the checks of a wait name the command that waits", () => {
  test("a poll interval that is too long", () => {
    expect(() => assertPollInterval(60_001, "function run")).toThrow(
      expect.objectContaining({ command: "function run" }),
    );
    expect(() => assertPollInterval(60_001)).toThrow(
      expect.objectContaining({ command: "workflow run" }),
    );
  });

  test("a timeout that is too long", () => {
    expect(() => assertWaitTimeout(2_147_483_648, "function run")).toThrow(
      expect.objectContaining({ command: "function run" }),
    );
    expect(() => assertWaitTimeout(2_147_483_648)).toThrow(
      expect.objectContaining({ command: "workflow run" }),
    );
  });
});

describe("assertPollInterval", () => {
  test("accepts the longest interval a finished run is protected for", () => {
    expect(() => assertPollInterval(60_000)).not.toThrow();
  });

  test("rejects a longer interval, since the run could be removed before the next poll", () => {
    expect(() => assertPollInterval(60_001)).toThrow(/interval/i);
  });
});

describe("assertWorkflowArg", () => {
  test.each([undefined, null, {}, { a: [1] }])("accepts %j", (value) => {
    expect(() => assertWorkflowArg(value as never)).not.toThrow();
  });

  test.each([5, "text", true, [1, 2]])(
    "rejects %j, which the platform ends without a message after the start",
    (value) => {
      expect(() => assertWorkflowArg(value as never)).toThrow(/JSON object/);
    },
  );
});

describe("pruneHint", () => {
  test("names the workspace and profile the run used, also with --include-unlabeled", () => {
    expect(
      pruneHint({ workspaceId: "ws-1", profile: "staging", includeUnlabeled: true }),
    ).toContain("tailor workflow prune --include-unlabeled");
    expect(pruneHint({ workspaceId: "ws-1", profile: "staging", includeUnlabeled: true })).toMatch(
      /ws-1/,
    );
    expect(pruneHint({ workspaceId: "ws-1", profile: "staging", includeUnlabeled: true })).toMatch(
      /staging/,
    );
  });

  test("leaves out --include-unlabeled unless asked", () => {
    expect(pruneHint({ workspaceId: "ws-1", profile: undefined })).not.toContain(
      "--include-unlabeled",
    );
  });
});
