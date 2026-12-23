import { type CallOptions, Code, ConnectError } from "@connectrpc/connect";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
  type WorkflowExecution,
  type WorkflowExecutionSchema,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { describe, expect, test, vi, type Mock } from "vitest";
import {
  sdkManagedLabelKey,
  sdkManagedLabelValue,
  sdkNameLabelKey,
  writeMetadataLabelsDirect,
} from "#/cli/deploy/label";
import { collectWarnings } from "#/cli/errors/warnings";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient, withSendGate } from "#/cli/test-helpers/operator-client";
import { matchesStatusFilter } from "#/cli/test-helpers/status-filter";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  assertNoActiveScriptWorkflow,
  liveMainJobExecutionId,
  mainJobExecutionId,
  outcomeJobExecutionId,
  readOutcome,
  withScriptWorkflow,
} from "./script-workflow";
import { activeWorkflowExecutionFilter } from "./temporary-workflow";
import type { ScriptInvoker } from "#/cli/function/script-executor";
import type * as LoggerModule from "#/cli/ui/logger";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { FunctionLogEntrySchema } from "@tailor-platform/tailor-proto/function_resource_pb";
import type { Jsonifiable } from "type-fest";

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

const invoker = { namespace: "auth", machineUserName: "seeder" } as ScriptInvoker;

interface MockClientOptions {
  status?: WorkflowExecution_Status;
  logs?: string[];
  result?: string;
  errorMessage?: string;
  /** Workflow left behind by an interrupted earlier run. */
  leftoverWorkflowId?: string;
  /** Executions of the leftover workflow, newest first. */
  leftoverExecutions?: MessageInitShape<typeof WorkflowExecutionSchema>[];
  /** Machine user lookup result: found (default), answered empty, or rejected as not found. */
  machineUser?: "found" | "empty" | "not-found";
}

function createMockClient(options: MockClientOptions = {}) {
  const calls: string[] = [];
  const record = <T>(name: string, value: T) => {
    calls.push(name);
    return Promise.resolve(value);
  };
  const client = mockOperatorClient({
    getAuthMachineUser: () => {
      calls.push("getAuthMachineUser");
      if (options.machineUser === "not-found") {
        return Promise.reject(new ConnectError("not found", Code.NotFound));
      }
      return Promise.resolve({ machineUser: options.machineUser === "empty" ? undefined : {} });
    },
    getWorkflowByName: () => {
      calls.push("getWorkflowByName");
      if (options.leftoverWorkflowId === undefined) {
        return Promise.reject(new ConnectError("not found", Code.NotFound));
      }
      return Promise.resolve({ workflow: { id: options.leftoverWorkflowId } });
    },
    listWorkflowExecutions: (request) => {
      calls.push("listWorkflowExecutions");
      if (options.leftoverWorkflowId === undefined) {
        return Promise.reject(new ConnectError("not found", Code.NotFound));
      }
      const executions = (options.leftoverExecutions ?? []).filter((execution) =>
        matchesStatusFilter(
          request.filter,
          execution.status ?? WorkflowExecution_Status.UNSPECIFIED,
        ),
      );
      const page = request.pageSize ? executions.slice(0, request.pageSize) : executions;
      return Promise.resolve({ executions: page, nextPageToken: "" });
    },
    deleteWorkflow: () => record("deleteWorkflow", {}),
    deleteWorkflowJobFunction: () => record("deleteWorkflowJobFunction", {}),
    deleteFunctionRegistry: () => record("deleteFunctionRegistry", {}),
    createFunctionRegistry: () => record("createFunctionRegistry", {}),
    createWorkflowJobFunction: () =>
      record("createWorkflowJobFunction", { jobFunction: { version: 1n } }),
    createWorkflow: () => record("createWorkflow", { workflow: { id: "wf-1" } }),
    startWorkflow: () => record("startWorkflow", { executionId: "exec-1" }),
    getWorkflowExecution: () =>
      Promise.resolve({
        execution: {
          status: options.status ?? WorkflowExecution_Status.SUCCESS,
          jobExecutions: [
            {
              executionId: "fn-1",
              kind: { case: "jobFunction", value: { name: "job" } },
              position: { depth: 0, parentWorkflowJobExecutionId: "" },
            },
          ],
        },
      }),
    getFunctionExecution: () =>
      Promise.resolve({
        execution: {
          logEntries: (options.logs ?? []).map(
            (message): MessageInitShape<typeof FunctionLogEntrySchema> => ({ message }),
          ),
          error: options.errorMessage ? { message: options.errorMessage } : undefined,
          result: options.result ?? "",
        },
      }),
  });
  return { client, calls };
}

const baseOptions = {
  workspaceId: "ws",
  name: "tailordb-seed--tailordb",
  description: "Temporary function for seeding",
  code: "export async function main() {}",
  invoker,
  appName: "my-app",
  leftoverNote: "It is removed by the next run.",
  pollIntervalMs: 1,
};

describe("withScriptWorkflow", () => {
  test.each([
    {
      owner: "the workspace's when no application owns them",
      appName: undefined,
      key: sdkManagedLabelKey,
      value: sdkManagedLabelValue,
      otherKey: sdkNameLabelKey,
    },
    {
      owner: "the application's when one owns them",
      appName: "my-app",
      key: sdkNameLabelKey,
      value: "my-app",
      otherKey: sdkManagedLabelKey,
    },
  ])("labels the resources as $owner", async ({ appName, key, value, otherKey }) => {
    const { client } = createMockClient({ result: '{"success":true}' });

    await withScriptWorkflow({ ...baseOptions, appName, client }, async (run) => {
      await run({});
    });

    const writes = vi.mocked(writeMetadataLabelsDirect).mock.calls.map(([, write]) => write);
    expect(writes).toHaveLength(3);
    for (const write of writes) {
      expect(write.labels).toHaveProperty(key, value);
      expect(write.labels).not.toHaveProperty(otherKey);
    }
  });

  test("registers the script once and starts it once per argument with the argument as JSON", async () => {
    const { client } = createMockClient({ result: '{"success":true}' });

    await withScriptWorkflow({ ...baseOptions, client }, async (run) => {
      await run({ chunk: 1 });
      await run({ chunk: 2 });
    });

    expect(client.createFunctionRegistry).toHaveBeenCalledTimes(1);
    expect(client.createWorkflow).toHaveBeenCalledTimes(1);
    expect(client.startWorkflow.mock.calls.map(([request]) => request.arg)).toEqual([
      '{"chunk":1}',
      '{"chunk":2}',
    ]);
    expect(client.startWorkflow.mock.calls[0]?.[0]).toMatchObject({
      workflowId: "wf-1",
      authInvoker: invoker,
    });
  });

  test("returns the logs and result of the job when the workflow succeeds", async () => {
    const { client } = createMockClient({
      logs: ["[tailordb] User: 1/1"],
      result: '{"success":true,"processed":{}}',
    });

    const outcome = await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(outcome).toEqual({
      success: true,
      logs: "[tailordb] User: 1/1",
      result: '{"success":true,"processed":{}}',
    });
  });

  test("reports the job's error message when the workflow fails", async () => {
    const { client } = createMockClient({
      status: WorkflowExecution_Status.FAILED,
      errorMessage: "Query cancelled due to runtime timeout",
    });

    const outcome = await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(outcome).toMatchObject({
      success: false,
      error: "Query cancelled due to runtime timeout",
    });
  });

  test("removes the workflow, job function and function after the callback", async () => {
    const { client, calls } = createMockClient();

    await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(calls.slice(-3)).toEqual([
      "deleteWorkflow",
      "deleteWorkflowJobFunction",
      "deleteFunctionRegistry",
    ]);
  });

  test("removes the resources and rethrows when the callback throws", async () => {
    const { client, calls } = createMockClient();

    await expect(
      withScriptWorkflow({ ...baseOptions, client }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(client.deleteWorkflow).toHaveBeenCalledWith(
      { workspaceId: "ws", workflowId: "wf-1" },
      { signal: expect.any(AbortSignal) },
    );
    expect(calls.at(-1)).toBe("deleteFunctionRegistry");
  });

  test.each(["empty", "not-found"] as const)(
    "stops before registering anything when the machine user lookup is %s",
    async (machineUser) => {
      const { client } = createMockClient({ machineUser });

      const run = withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

      await expect(run).rejects.toMatchObject({
        code: "MACHINE_USER_NOT_FOUND",
        message: expect.stringContaining("seeder"),
      });
      expect(client.createFunctionRegistry).not.toHaveBeenCalled();
      expect(client.startWorkflow).not.toHaveBeenCalled();
    },
  );

  test("looks the machine user up in the invoker's auth namespace", async () => {
    const { client } = createMockClient();

    await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(client.getAuthMachineUser).toHaveBeenCalledWith({
      workspaceId: "ws",
      authNamespace: "auth",
      name: "seeder",
    });
  });

  test("rethrows an error of the machine user lookup other than not found", async () => {
    const { client } = createMockClient();
    client.getAuthMachineUser.mockRejectedValue(new ConnectError("denied", Code.PermissionDenied));

    const run = withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    await expect(run).rejects.toThrow("denied");
  });

  test.each([
    [WorkflowExecution_Status.SUCCESS, "unknown whether the script's changes were applied"],
    [WorkflowExecution_Status.FAILED, "Script execution failed with unknown error"],
  ])(
    "reports the outcome of a %s workflow whose job execution the platform has no record of",
    async (status, error) => {
      const { client } = createMockClient({ status });
      client.getFunctionExecution.mockRejectedValue(new ConnectError("not found", Code.NotFound));

      const outcome = await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

      expect(outcome).toMatchObject({ success: false, error: expect.stringContaining(error) });
      expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);
    },
  );

  test("reads the job's outcome again after a transient error", async () => {
    const { client } = createMockClient({ result: '{"success":true}' });
    client.getFunctionExecution
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockImplementation(() =>
        Promise.resolve({
          execution: { logEntries: [], error: undefined, result: '{"success":true}' },
        }),
      );

    const outcome = await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(outcome).toMatchObject({ success: true, result: '{"success":true}' });
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);
  });

  test("reports an unknown outcome when a finished workflow's job result cannot be found", async () => {
    const { client } = createMockClient();
    client.getFunctionExecution.mockResolvedValue(omitUndefined({ execution: undefined }));

    const outcome = await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(outcome).toMatchObject({
      success: false,
      error: expect.stringContaining("unknown whether the script's changes were applied"),
    });
  });

  test("tells how a resource that could not be removed gets removed", async () => {
    const { client } = createMockClient();
    client.deleteWorkflow.mockRejectedValue(new ConnectError("Build failed.", Code.Unavailable));

    const { warnings } = await collectWarnings(() =>
      withScriptWorkflow({ ...baseOptions, client }, (run) => run({})),
    );

    expect(vi.mocked(logger.warn).mock.calls.map(([message]) => message)).toEqual([
      "Could not remove the temporary script workflow 'tailordb-seed--tailordb'. It is removed by the next run. Reason: [unavailable] Build failed.",
    ]);
    expect(warnings).toEqual([
      {
        type: "temporaryResourcesRemain",
        message:
          "Could not remove the temporary script workflow 'tailordb-seed--tailordb'. It is removed by the next run. Reason: [unavailable] Build failed.",
        context: {
          subject: "script",
          resources: [{ kind: "workflow", name: "tailordb-seed--tailordb" }],
          error: {
            code: "RPC_UNAVAILABLE",
            message: "[unavailable] Build failed.",
            suggestion:
              "Check network connectivity and platform availability. A write may already have completed; inspect the current resource state before retrying.",
          },
        },
      },
    ]);
  });

  test("stops without removing anything when an earlier run of the workflow is still executing", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "wf-old",
      leftoverExecutions: [{ id: "exec-old", status: WorkflowExecution_Status.RUNNING }],
    });

    const run = withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    await expect(run).rejects.toMatchObject({
      code: "SCRIPT_WORKFLOW_EXECUTION_ACTIVE",
      context: { workflowName: "tailordb-seed--tailordb", executionId: "exec-old" },
    });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
  });

  test("reclaims the leftovers of an earlier run that has finished", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "wf-old",
      leftoverExecutions: [{ id: "exec-old", status: WorkflowExecution_Status.FAILED }],
    });

    await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(client.deleteWorkflow).toHaveBeenCalledWith(
      { workspaceId: "ws", workflowId: "wf-old" },
      { signal: expect.any(AbortSignal) },
    );
  });

  test("reclaims the leftovers of an interrupted run before registering the script", async () => {
    const { client, calls } = createMockClient({ leftoverWorkflowId: "wf-old" });

    await withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));

    expect(calls.indexOf("deleteWorkflow")).toBeLessThan(calls.indexOf("createFunctionRegistry"));
  });

  test("waits for the leftovers of an earlier run to be removed however long it takes, before registering the script", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(logger.warn).mockClear();
      const { client, calls } = createMockClient({ leftoverWorkflowId: "wf-old" });
      client.deleteWorkflow.mockImplementationOnce(
        (_request, options) =>
          new Promise((resolve, reject) => {
            setTimeout(() => resolve({}), 40_000);
            options?.signal?.addEventListener("abort", () =>
              reject(new ConnectError("canceled", Code.Canceled)),
            );
          }),
      );
      const done = withScriptWorkflow({ ...baseOptions, client }, (run) => run({}));
      await vi.advanceTimersByTimeAsync(40_000);
      await done;

      expect(logger.warn).not.toHaveBeenCalled();
      expect(calls.indexOf("deleteWorkflowJobFunction")).toBeLessThan(
        calls.indexOf("createFunctionRegistry"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  const removals = ["deleteWorkflow", "deleteWorkflowJobFunction", "deleteFunctionRegistry"];
  const removedAfterReclaiming = (calls: string[]) => {
    const reclaimed = calls.indexOf("deleteFunctionRegistry");
    if (reclaimed < 0) return [];
    return calls.slice(reclaimed + 1).filter((name) => removals.includes(name));
  };
  const executionWith = (status: WorkflowExecution_Status) =>
    Promise.resolve({ execution: { status, jobExecutions: [] } });
  const abortDuring = <A extends unknown[], R>(
    method: Mock<(...args: A) => R>,
    abort: () => void,
  ) => {
    const answer = assertDefined(method.getMockImplementation(), "no answer to abort during");
    method.mockImplementationOnce((...args) => {
      abort();
      return answer(...args);
    });
  };
  const steps = [
    "getAuthMachineUser",
    "listWorkflowExecutions",
    "getWorkflowByName",
    "createFunctionRegistry",
    "createWorkflowJobFunction",
    "use",
    "startWorkflow",
    "getWorkflowExecution",
  ] as const;

  test.each<{
    when: string;
    arrange: (client: ReturnType<typeof createMockClient>["client"], abort: () => void) => void;
    abortBeforeSending?: "createFunctionRegistry" | "createWorkflowJobFunction" | "startWorkflow";
    abortBeforeRun?: true;
    pollIntervalMs?: number;
    lastStep: (typeof steps)[number] | undefined;
    removed: string[];
  }>([
    {
      when: "before the call",
      arrange: (_client, abort) => abort(),
      lastStep: undefined,
      removed: [],
    },
    {
      when: "while the machine user is looked up",
      arrange: (client, abort) => abortDuring(client.getAuthMachineUser, abort),
      lastStep: "getAuthMachineUser",
      removed: [],
    },
    {
      when: "while earlier runs are looked for",
      arrange: (client, abort) => abortDuring(client.listWorkflowExecutions, abort),
      lastStep: "listWorkflowExecutions",
      removed: [],
    },
    {
      when: "while the leftovers of an earlier run are removed",
      arrange: (client, abort) => abortDuring(client.deleteFunctionRegistry, abort),
      lastStep: "getWorkflowByName",
      removed: [],
    },
    {
      when: "while the script is uploaded",
      arrange: (client, abort) => abortDuring(client.createFunctionRegistry, abort),
      lastStep: "createFunctionRegistry",
      removed: ["deleteWorkflowJobFunction", "deleteFunctionRegistry"],
    },
    {
      when: "while the script's upload waits to be sent",
      arrange: () => {},
      abortBeforeSending: "createFunctionRegistry",
      lastStep: "getWorkflowByName",
      removed: ["deleteWorkflowJobFunction", "deleteFunctionRegistry"],
    },
    {
      when: "while the workflow's first request waits to be sent",
      arrange: () => {},
      abortBeforeSending: "createWorkflowJobFunction",
      lastStep: "createFunctionRegistry",
      removed: ["deleteWorkflowJobFunction", "deleteFunctionRegistry"],
    },
    {
      when: "while the workflow is created",
      arrange: (client, abort) => abortDuring(client.createWorkflow, abort),
      lastStep: "createWorkflowJobFunction",
      removed: removals,
    },
    {
      when: "before a run starts",
      arrange: () => {},
      abortBeforeRun: true,
      lastStep: "use",
      removed: removals,
    },
    {
      when: "while the run's start is sent",
      arrange: (client, abort) => abortDuring(client.startWorkflow, abort),
      lastStep: "startWorkflow",
      removed: [],
    },
    {
      when: "while the run's start waits to be sent",
      arrange: () => {},
      abortBeforeSending: "startWorkflow",
      lastStep: "use",
      removed: removals,
    },
    {
      when: "while the run is polled",
      arrange: (client, abort) =>
        client.getWorkflowExecution.mockImplementationOnce(() => {
          abort();
          return executionWith(WorkflowExecution_Status.RUNNING);
        }),
      lastStep: "getWorkflowExecution",
      removed: [],
    },
    {
      when: "while a transient poll failure is retried",
      arrange: (client, abort) =>
        client.getWorkflowExecution.mockImplementationOnce(() => {
          abort();
          return Promise.reject(new ConnectError("unavailable", Code.Unavailable));
        }),
      lastStep: "getWorkflowExecution",
      removed: [],
    },
    {
      when: "while the poll that finds the run finished is answered",
      arrange: (client, abort) =>
        client.getWorkflowExecution.mockImplementationOnce(() => {
          abort();
          return executionWith(WorkflowExecution_Status.SUCCESS);
        }),
      lastStep: "getWorkflowExecution",
      removed: removals,
    },
    {
      when: "while the finished run's outcome is read",
      arrange: (client, abort) =>
        client.getFunctionExecution.mockImplementationOnce(() => {
          abort();
          return Promise.reject(new ConnectError("canceled", Code.Canceled));
        }),
      lastStep: "getWorkflowExecution",
      removed: removals,
    },
    {
      when: "while the read of the finished run's outcome waits to be retried",
      arrange: (client, abort) =>
        client.getFunctionExecution.mockImplementationOnce(() => {
          setTimeout(abort, 0);
          return Promise.reject(new ConnectError("unavailable", Code.Unavailable));
        }),
      pollIntervalMs: 60_000,
      lastStep: "getWorkflowExecution",
      removed: removals,
    },
  ])(
    "rejects with the signal's reason when it aborts $when, removing the resources only when no run may still execute",
    async ({ arrange, abortBeforeSending, abortBeforeRun, pollIntervalMs, lastStep, removed }) => {
      const { client, calls: recorded } = createMockClient({ result: '{"success":true}' });
      const controller = new AbortController();
      const reason = new Error("stopped");
      const abort = () => controller.abort(reason);
      arrange(client, abort);
      const sending = withSendGate(client, (method) => {
        if (method === abortBeforeSending) abort();
      });
      let used = 0;

      const done = withScriptWorkflow(
        {
          ...baseOptions,
          ...omitUndefined({ pollIntervalMs }),
          client: sending,
          signal: controller.signal,
        },
        async (run) => {
          used += 1;
          if (abortBeforeRun) abort();
          return await run({});
        },
      );

      await expect(done).rejects.toBe(reason);
      const reached = lastStep === undefined ? -1 : steps.indexOf(lastStep);
      expect({
        getAuthMachineUser: client.getAuthMachineUser.mock.calls.length,
        listWorkflowExecutions: client.listWorkflowExecutions.mock.calls.length,
        getWorkflowByName: client.getWorkflowByName.mock.calls.length,
        createFunctionRegistry: client.createFunctionRegistry.mock.calls.length,
        createWorkflowJobFunction: client.createWorkflowJobFunction.mock.calls.length,
        use: used,
        startWorkflow: client.startWorkflow.mock.calls.length,
        getWorkflowExecution: client.getWorkflowExecution.mock.calls.length,
      }).toEqual(Object.fromEntries(steps.map((step, index) => [step, index <= reached ? 1 : 0])));
      expect(removedAfterReclaiming(recorded)).toEqual(removed);
    },
  );

  type SilentRead = (request: unknown, options?: CallOptions) => Promise<never>;
  test.each([
    {
      read: "the machine user",
      arrange: (client: ReturnType<typeof createMockClient>["client"], answer: SilentRead) =>
        client.getAuthMachineUser.mockImplementationOnce(answer),
    },
    {
      read: "the executions of an earlier run",
      arrange: (client: ReturnType<typeof createMockClient>["client"], answer: SilentRead) =>
        client.listWorkflowExecutions.mockImplementationOnce(answer),
    },
    {
      read: "the workflow an earlier run left",
      arrange: (client: ReturnType<typeof createMockClient>["client"], answer: SilentRead) =>
        client.getWorkflowByName.mockImplementationOnce(answer),
    },
  ])(
    "rejects with the signal's reason, registering nothing, when it aborts while it reads $read",
    async ({ arrange }) => {
      const { client } = createMockClient();
      const controller = new AbortController();
      const sent = Promise.withResolvers<void>();
      arrange(client, (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      });

      const done = withScriptWorkflow(
        { ...baseOptions, client, signal: controller.signal },
        (run) => run({}),
      );
      await sent.promise;
      controller.abort("stopped");

      await expect(done).rejects.toBe("stopped");
      expect(client.createFunctionRegistry).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      when: "fails without telling whether an execution started",
      code: Code.Unavailable,
      abort: false,
      removed: [],
    },
    {
      when: "fails without telling whether an execution started, once the signal aborted",
      code: Code.Unavailable,
      abort: true,
      removed: [],
    },
    { when: "is refused", code: Code.InvalidArgument, abort: false, removed: removals },
  ])(
    "rethrows when a run's start $when, removing the resources only when no execution can exist",
    async ({ code, abort, removed }) => {
      const { client, calls } = createMockClient();
      const controller = new AbortController();
      client.startWorkflow.mockImplementation(async () => {
        if (abort) controller.abort("stopped");
        throw new ConnectError("start", code);
      });

      const done = withScriptWorkflow(
        { ...baseOptions, client, signal: controller.signal },
        (run) => run({}),
      );

      await expect(done).rejects.toThrow("start");
      expect(removedAfterReclaiming(calls)).toEqual(removed);
    },
  );

  test("removes the resources when a run's argument cannot be serialized", async () => {
    const { client, calls } = createMockClient();
    const circular: { self?: Jsonifiable } = {};
    circular.self = circular;

    const done = withScriptWorkflow({ ...baseOptions, client }, (run) => run(circular));

    await expect(done).rejects.toThrow(TypeError);
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(removedAfterReclaiming(calls)).toEqual(removals);
  });

  test("sends its signal with each poll and with the read of the outcome", async () => {
    const { client } = createMockClient({ result: '{"success":true}' });
    const { signal } = new AbortController();

    await withScriptWorkflow({ ...baseOptions, client, signal }, (run) => run({}));

    expect(client.getWorkflowExecution).toHaveBeenCalledWith(expect.anything(), { signal });
    expect(client.getFunctionExecution).toHaveBeenCalledWith(expect.anything(), { signal });
  });

  test("leaves the resources in place, with a warning, when polling a started run fails for good", async () => {
    const { client, calls } = createMockClient();
    client.getWorkflowExecution.mockRejectedValue(new ConnectError("lost", Code.Internal));

    const { value: failure, warnings } = await collectWarnings(() =>
      withScriptWorkflow({ ...baseOptions, client }, (run) => run({})).catch(
        (error: unknown) => error,
      ),
    );

    expect((failure as Error).message).toContain("lost");
    expect(removedAfterReclaiming(calls)).toEqual([]);
    const message =
      "The temporary script workflow 'tailordb-seed--tailordb', job function 'tailordb-seed--tailordb', and function 'tailordb-seed--tailordb' are kept, since an execution a run started may still be running. Until it finishes, the next run stops with SCRIPT_WORKFLOW_EXECUTION_ACTIVE. It is removed by the next run.";
    expect(vi.mocked(logger.warn).mock.calls.map(([warned]) => warned)).toEqual([message]);
    expect(warnings).toEqual([
      {
        type: "temporaryResourcesRemain",
        message,
        context: {
          subject: "script",
          resources: [
            { kind: "workflow", name: "tailordb-seed--tailordb" },
            { kind: "job function", name: "tailordb-seed--tailordb" },
            { kind: "function", name: "tailordb-seed--tailordb" },
          ],
        },
      },
    ]);
  });
});

describe("assertNoActiveScriptWorkflow", () => {
  const running = [
    { id: "exec-old", status: WorkflowExecution_Status.RUNNING },
  ] satisfies MessageInitShape<typeof WorkflowExecutionSchema>[];

  test("names the workspace and profile in the command that inspects the running execution", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "wf-old",
      leftoverExecutions: running,
    });

    const check = assertNoActiveScriptWorkflow({
      client,
      workspaceId: "ws",
      names: ["tailordb-seed--tailordb"],
      profile: "staging",
    });

    await expect(check).rejects.toMatchObject({
      suggestion: expect.stringMatching(
        /^An earlier run that was interrupted or stopped can still be executing\. .*tailor workflow executions exec-old --workspace-id=ws --profile=staging/,
      ),
    });
  });

  test("passes when none of the workflows exists", async () => {
    const { client } = createMockClient();

    await expect(
      assertNoActiveScriptWorkflow({ client, workspaceId: "ws", names: ["a", "b"] }),
    ).resolves.toBeUndefined();
  });

  test("passes when the workflow's executions have all finished", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "wf-old",
      leftoverExecutions: [{ id: "exec-old", status: WorkflowExecution_Status.SUCCESS }],
    });

    await expect(
      assertNoActiveScriptWorkflow({ client, workspaceId: "ws", names: ["a"] }),
    ).resolves.toBeUndefined();
  });

  test("rejects with a running execution that sits behind more than 20 newer finished ones", async () => {
    const finished = Array.from({ length: 25 }, (_, index) => ({
      id: `exec-done-${index}`,
      status: WorkflowExecution_Status.SUCCESS,
    }));
    const { client } = createMockClient({
      leftoverWorkflowId: "wf-old",
      leftoverExecutions: [
        ...finished,
        { id: "exec-old", status: WorkflowExecution_Status.RUNNING },
      ],
    });

    await expect(
      assertNoActiveScriptWorkflow({ client, workspaceId: "ws", names: ["a"] }),
    ).rejects.toMatchObject({ context: { executionId: "exec-old" } });
  });

  test("asks the platform for the executions that have not finished, not the newest ones", async () => {
    const { client } = createMockClient({ leftoverWorkflowId: "wf-old", leftoverExecutions: [] });

    await assertNoActiveScriptWorkflow({ client, workspaceId: "ws", names: ["a"] });

    expect(client.listWorkflowExecutions).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowName: "a",
        pageSize: 1,
        filter: activeWorkflowExecutionFilter(),
      }),
    );
  });
});

describe("the main job of a workflow execution", () => {
  const row = (
    executionId: string,
    depth: number,
    kind: "jobFunction" | "wait" = "jobFunction",
  ) => ({
    executionId,
    kind: { case: kind, value: { name: "job" } },
    position: { depth, parentWorkflowJobExecutionId: depth === 0 ? "" : "job-main" },
  });
  const executionOf = (...rows: ReturnType<typeof row>[]) =>
    ({
      status: WorkflowExecution_Status.SUCCESS,
      jobExecutions: rows,
    }) as unknown as WorkflowExecution;

  test("is the job at depth 0 even when the jobs it started are listed after it", () => {
    expect(mainJobExecutionId(executionOf(row("fn-main", 0), row("fn-child", 1)))).toBe("fn-main");
  });

  test("is the job at depth 0 even when the jobs it started are listed before it", () => {
    expect(mainJobExecutionId(executionOf(row("fn-child", 1), row("fn-main", 0)))).toBe("fn-main");
  });

  test("is the last row at depth 0 when the main job was recorded more than once", () => {
    expect(
      mainJobExecutionId(executionOf(row("fn-first", 0), row("fn-child", 1), row("fn-last", 0))),
    ).toBe("fn-last");
  });

  test("is never a wait checkpoint, which runs no function", () => {
    expect(mainJobExecutionId(executionOf(row("nil", 0, "wait"), row("fn-main", 0)))).toBe(
      "fn-main",
    );
  });

  test("is read for the result, not the job it started", async () => {
    const client = mockOperatorClient({
      getFunctionExecution: async (request) => ({
        execution: {
          logEntries: [],
          result: request.executionId === "fn-main" ? '"main"' : '"child"',
        },
      }),
    });

    const outcome = await readOutcome({
      client: client,
      workspaceId: "ws",
      execution: executionOf(row("fn-main", 0), row("fn-child", 1)),
      pollInterval: 1,
      signal: undefined,
    });

    expect(outcome).toEqual({
      success: true,
      logs: "",
      result: '"main"',
      jobFunctionName: "job",
    });
  });
});

describe("the job a finished run's outcome is read from", () => {
  const job = (executionId: string, depth: number, status: WorkflowJobExecution_Status) => ({
    executionId,
    status,
    kind: { case: "jobFunction", value: { name: "job" } },
    position: { depth, parentWorkflowJobExecutionId: depth === 0 ? "" : "job-main" },
  });
  const failedRun = (...rows: ReturnType<typeof job>[]) =>
    ({
      status: WorkflowExecution_Status.FAILED,
      jobExecutions: rows,
    }) as unknown as WorkflowExecution;
  const { FAILED, SUCCESS } = WorkflowJobExecution_Status;

  test("is the deepest job that failed, since the main job only reports that a job it started did not return", () => {
    expect(
      outcomeJobExecutionId(failedRun(job("fn-main", 0, FAILED), job("fn-child", 1, FAILED))),
    ).toBe("fn-child");
  });

  test("is the main job when it failed on its own and the jobs it started succeeded", () => {
    expect(
      outcomeJobExecutionId(failedRun(job("fn-main", 0, FAILED), job("fn-child", 1, SUCCESS))),
    ).toBe("fn-main");
  });

  test("is the main job of a run that succeeded", () => {
    const run = {
      status: WorkflowExecution_Status.SUCCESS,
      jobExecutions: [job("fn-main", 0, SUCCESS), job("fn-child", 1, FAILED)],
    } as unknown as WorkflowExecution;

    expect(outcomeJobExecutionId(run)).toBe("fn-main");
  });

  describe("for a run that started other jobs", () => {
    const named = (
      executionId: string,
      depth: number,
      status: WorkflowJobExecution_Status,
      name: string,
    ) => ({
      ...job(executionId, depth, status),
      kind: { case: "jobFunction", value: { name } },
    });
    const logsOf = (logs: Record<string, string>) =>
      mockOperatorClient({
        getFunctionExecution: async (request) => {
          const log = logs[request.executionId ?? ""];
          return {
            execution: {
              logEntries: log ? [{ message: log }] : [],
              result: request.executionId === "fn-main" ? '"main"' : '"child"',
            },
          };
        },
      });
    const succeeded = {
      status: WorkflowExecution_Status.SUCCESS,
      jobExecutions: [
        named("fn-main", 0, SUCCESS, "run-main"),
        named("fn-child", 1, SUCCESS, "run-child"),
      ],
    } as unknown as WorkflowExecution;

    test("reports the logs of every job, each line marked with its job", async () => {
      const client = logsOf({ "fn-main": "main line 1\nmain line 2", "fn-child": "child line" });

      const outcome = await readOutcome({
        client: client,
        workspaceId: "ws",
        execution: succeeded,
        pollInterval: 1,
        signal: undefined,
        jobLabel: (name) => name.replace("run-", ""),
      });

      expect(outcome.logs).toBe("[main] main line 1\n[main] main line 2\n[child] child line");
      expect(outcome.result).toBe('"main"');
    });

    test("reports the logs of the parent too when a child failed, and the error of the child", async () => {
      const failed = {
        status: WorkflowExecution_Status.FAILED,
        jobExecutions: [
          named("fn-main", 0, FAILED, "run-main"),
          named("fn-child", 1, FAILED, "run-child"),
        ],
      } as unknown as WorkflowExecution;
      const client = mockOperatorClient({
        getFunctionExecution: async (request) => ({
          execution:
            request.executionId === "fn-child"
              ? { logEntries: [{ message: "child log" }], result: "", error: { message: "boom" } }
              : { logEntries: [{ message: "parent log" }], result: "" },
        }),
      });

      const outcome = await readOutcome({
        client: client,
        workspaceId: "ws",
        execution: failed,
        pollInterval: 1,
        signal: undefined,
      });

      expect(outcome.logs).toBe("[run-main] parent log\n[run-child] child log");
      expect(outcome).toMatchObject({ success: false, error: "boom" });
    });

    test("still reports the outcome when the log of another job cannot be read", async () => {
      const client = mockOperatorClient({
        getFunctionExecution: async (request) => {
          if (request.executionId === "fn-child") throw new Error("lookup failed");
          return { execution: { logEntries: [{ message: "main line" }], result: '"main"' } };
        },
      });

      const outcome = await readOutcome({
        client: client,
        workspaceId: "ws",
        execution: succeeded,
        pollInterval: 1,
        signal: undefined,
        jobLabel: (name) => name.replace("run-", ""),
      });

      expect(outcome).toEqual({
        success: true,
        logs: "[main] main line",
        result: '"main"',
        jobFunctionName: "run-main",
      });
    });

    test("rejects with the signal's reason when it aborts while the log of another job is read", async () => {
      const controller = new AbortController();
      const reason = new Error("stopped");
      const client = mockOperatorClient({
        getFunctionExecution: async (request) => {
          if (request.executionId === "fn-child") {
            controller.abort(reason);
            throw new ConnectError("canceled", Code.Canceled);
          }
          return { execution: { logEntries: [{ message: "main line" }], result: '"main"' } };
        },
      });

      const outcome = readOutcome({
        client: client,
        workspaceId: "ws",
        execution: succeeded,
        pollInterval: 1,
        signal: controller.signal,
      });

      await expect(outcome).rejects.toBe(reason);
    });

    test("reads the logs of the jobs it started at the same time", async () => {
      let inFlight = 0;
      let peak = 0;
      const client = mockOperatorClient({
        getFunctionExecution: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight -= 1;
          return { execution: { logEntries: [{ message: "x" }], result: '"r"' } };
        },
      });
      const manyJobs = {
        status: WorkflowExecution_Status.SUCCESS,
        jobExecutions: [
          named("fn-main", 0, SUCCESS, "run-main"),
          named("fn-a", 1, SUCCESS, "run-a"),
          named("fn-b", 1, SUCCESS, "run-b"),
          named("fn-c", 1, SUCCESS, "run-c"),
        ],
      } as unknown as WorkflowExecution;

      await readOutcome({
        client: client,
        workspaceId: "ws",
        execution: manyJobs,
        pollInterval: 1,
        signal: undefined,
      });

      expect(peak).toBe(3);
    });

    test("names the job function the outcome was read from", async () => {
      const outcome = await readOutcome({
        client: logsOf({}),
        workspaceId: "ws",
        execution: succeeded,
        pollInterval: 1,
        signal: undefined,
      });

      expect(outcome.jobFunctionName).toBe("run-main");
    });
  });

  describe("for a run that was canceled while its main job waited for a job it started", () => {
    const { CANCELED } = WorkflowJobExecution_Status;
    const canceledRun = (...rows: ReturnType<typeof job>[]) =>
      ({
        status: WorkflowExecution_Status.CANCELED,
        jobExecutions: rows,
      }) as unknown as WorkflowExecution;
    const callRecord = '{"arg":{},"arg_hash":"abc","call_index":0,"job_name":"child"}';

    test("is the job that was canceled, not the main job that only holds the record of its call", () => {
      expect(
        outcomeJobExecutionId(
          canceledRun(job("fn-main", 0, SUCCESS), job("fn-child", 1, CANCELED)),
        ),
      ).toBe("fn-child");
    });

    test("reports a cancellation, not the record of the suspended call, as the error", async () => {
      const client = mockOperatorClient({
        getFunctionExecution: async () => ({
          execution: { logEntries: [], result: callRecord },
        }),
      });

      const outcome = await readOutcome({
        client: client,
        workspaceId: "ws",
        execution: canceledRun(job("fn-main", 0, CANCELED)),
        pollInterval: 1,
        signal: undefined,
      });

      expect(outcome).toMatchObject({ success: false, error: "Script execution was canceled" });
    });
  });

  test("gives the error of the job that failed, not the main job's bookkeeping, when read", async () => {
    const client = mockOperatorClient({
      getFunctionExecution: async (request) => ({
        execution:
          request.executionId === "fn-child"
            ? { logEntries: [], result: "", error: { message: "boom-from-child" } }
            : { logEntries: [], result: '{"call_index":0,"job_name":"child"}' },
      }),
    });

    const outcome = await readOutcome({
      client: client,
      workspaceId: "ws",
      execution: failedRun(job("fn-main", 0, FAILED), job("fn-child", 1, FAILED)),
      pollInterval: 1,
      signal: undefined,
    });

    expect(outcome).toMatchObject({ success: false, error: "boom-from-child" });
  });
});

describe("the main job of a run that is going", () => {
  const row = (executionId: string, depth: number, status: WorkflowJobExecution_Status) => ({
    executionId,
    status,
    kind: { case: "jobFunction", value: { name: "job" } },
    position: { depth, parentWorkflowJobExecutionId: depth === 0 ? "" : "job-main" },
  });
  const running = (...rows: ReturnType<typeof row>[]) =>
    ({
      status: WorkflowExecution_Status.RUNNING,
      jobExecutions: rows,
    }) as unknown as WorkflowExecution;
  const { RUNNING, SUSPEND, WAITING } = WorkflowJobExecution_Status;

  test("has no execution id while it is suspended waiting for a job it started, which holds only a record of the call", () => {
    expect(
      liveMainJobExecutionId(running(row("fn-first", 0, SUSPEND), row("fn-child", 1, RUNNING))),
    ).toBe(undefined);
  });

  test("has no execution id while it waits at a wait point", () => {
    expect(liveMainJobExecutionId(running(row("fn-first", 0, WAITING)))).toBe(undefined);
  });

  test("is the execution it was run again as, once the job it waited for has finished", () => {
    expect(
      liveMainJobExecutionId(running(row("fn-again", 0, RUNNING), row("fn-child", 1, RUNNING))),
    ).toBe("fn-again");
  });
});
