import { stripVTControlCharacters } from "node:util";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import {
  FunctionExecution_Status,
  FunctionExecutionSchema,
  FunctionLogSeverity,
  FunctionLogSource,
} from "@tailor-platform/tailor-proto/function_resource_pb";
import { PageDirection } from "@tailor-platform/tailor-proto/resource_pb";
import {
  WorkflowExecution_Status,
  WorkflowExecutionSchema,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { executionsCommand } from "#/cli/commands/workflow/executions";
import { waitCommand } from "#/cli/commands/workflow/wait";
import { errorToJson } from "#/cli/errors/error-json";
import { collectWarnings } from "#/cli/errors/warnings";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  getWorkflowExecutionWith,
  listWorkflowExecutionsWith,
  printExecutionWithLogs,
} from "./executions";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  WorkflowJobExecutionSchema,
  WorkflowSchema,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";

function execution(
  status: WorkflowExecution_Status,
  jobExecutions: MessageInitShape<typeof WorkflowJobExecutionSchema>[] = [],
): MessageInitShape<typeof WorkflowExecutionSchema> {
  return {
    id: "execution-1",
    workflowName: "my-workflow",
    status,
    jobExecutions,
  };
}

const runningJob = {
  id: "job-1",
  stackedJobName: "main",
  kind: { case: "jobFunction", value: { name: "main" } },
  position: { parentWorkflowJobExecutionId: "", depth: 0 },
  status: WorkflowJobExecution_Status.RUNNING,
  executionId: "fn-exec-1",
} satisfies MessageInitShape<typeof WorkflowJobExecutionSchema>;

describe("getWorkflowExecution", () => {
  beforeEach(() => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
  });

  test("returns wait diagnostics when waiting times out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: () => {
          vi.setSystemTime(Date.now() + 5);
          return { execution: execution(WorkflowExecution_Status.PENDING) };
        },
      }),
    });

    const { wait } = await getWorkflowExecutionWith(deps, {
      executionId: "execution-1",
      interval: 1,
      timeout: 5,
      until: "success",
    });

    const result = await wait();

    expect(result).toMatchObject({
      id: "execution-1",
      status: "PENDING",
      statusClass: "transient",
      timedOut: true,
      lastError: null,
    });
    expect(result.attempts).toBeGreaterThan(0);
  });

  test("fetches each job's function execution by id and exposes its log entries", async () => {
    const client = mockOperatorClient({
      getWorkflowExecution: {
        execution: execution(WorkflowExecution_Status.RUNNING, [runningJob]),
      },
      getFunctionExecution: {
        execution: create(FunctionExecutionSchema, {
          id: "fn-exec-1",
          status: FunctionExecution_Status.RUNNING,
          logEntries: [
            {
              message: "step 1",
              severity: FunctionLogSeverity.INFO,
              timestamp: timestampFromDate(new Date("2026-09-05T00:00:00.000Z")),
              source: FunctionLogSource.USER,
            },
            {
              message: "runs close to the limit",
              severity: FunctionLogSeverity.WARNING,
              timestamp: timestampFromDate(new Date("2026-09-05T00:00:01.000Z")),
              source: FunctionLogSource.PLATFORM,
            },
          ],
        }),
      },
    });
    const deps = fakeCliDeps({ client });

    const { execution: detail } = await getWorkflowExecutionWith(deps, {
      executionId: "execution-1",
      logs: true,
    });

    expect(client.getFunctionExecution).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      executionId: "fn-exec-1",
    });
    expect(detail.jobDetails).toEqual([
      expect.objectContaining({
        kind: { type: "jobFunction", name: "main" },
        position: { parentJobExecutionId: null, callIndex: null, branchIndex: null, depth: 0 },
        logs: "step 1\nruns close to the limit",
        result: undefined,
        logEntries: [
          {
            message: "step 1",
            severity: "INFO",
            timestamp: new Date("2026-09-05T00:00:00.000Z"),
            source: "USER",
          },
          {
            message: "runs close to the limit",
            severity: "WARNING",
            timestamp: new Date("2026-09-05T00:00:01.000Z"),
            source: "PLATFORM",
          },
        ],
      }),
    ]);
  });

  test("omits log entries when the function execution has none", async () => {
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: {
          execution: execution(WorkflowExecution_Status.SUCCESS, [runningJob]),
        },
        getFunctionExecution: {
          execution: create(FunctionExecutionSchema, {
            id: "fn-exec-1",
            status: FunctionExecution_Status.SUCCESS,
            result: "1",
          }),
        },
      }),
    });

    const { execution: detail } = await getWorkflowExecutionWith(deps, {
      executionId: "execution-1",
      logs: true,
    });

    expect(detail.jobDetails?.[0]).toMatchObject({ logs: undefined, result: "1" });
    expect(detail.jobDetails?.[0]?.logEntries).toBeUndefined();
  });

  test("rejects with the documented code when the Platform does not find the execution", async () => {
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: () =>
          Promise.reject(new ConnectError("execution not found", Code.NotFound)),
      }),
    });

    await expect(
      getWorkflowExecutionWith(deps, { executionId: "execution-1" }),
    ).rejects.toMatchObject({
      code: "WORKFLOW_EXECUTION_NOT_FOUND",
      message: "Execution 'execution-1' not found.",
      context: { executionId: "execution-1" },
    });
  });

  test("keeps the job info quietly when the function execution is not found", async () => {
    using stderr = captureStderr();
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: {
          execution: execution(WorkflowExecution_Status.RUNNING, [runningJob]),
        },
        getFunctionExecution: () => Promise.reject(new ConnectError("gone", Code.NotFound)),
      }),
    });

    const { execution: detail } = await getWorkflowExecutionWith(deps, {
      executionId: "execution-1",
      logs: true,
    });

    expect(detail.jobDetails).toEqual([
      expect.objectContaining({ kind: { type: "jobFunction", name: "main" } }),
    ]);
    expect(detail.jobDetails?.[0]).not.toHaveProperty("logEntries");
    expect(detail.warnings).toBeUndefined();
    expect(stderr.output).toBe("");
  });

  test("returns and records a warning and keeps the job info when the function execution lookup fails otherwise", async () => {
    using stderr = captureStderr();
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: {
          execution: execution(WorkflowExecution_Status.RUNNING, [runningJob]),
        },
        getFunctionExecution: () => Promise.reject(new ConnectError("try later", Code.Unavailable)),
      }),
    });

    const read = await collectWarnings(() =>
      getWorkflowExecutionWith(deps, {
        executionId: "execution-1",
        logs: true,
        interval: 1,
        timeout: 5,
        until: "success",
      }),
    );
    const { execution: detail, wait } = read.value;

    expect(detail.jobDetails).toEqual([
      expect.objectContaining({ kind: { type: "jobFunction", name: "main" } }),
    ]);
    const warning = {
      type: "workflowLogsNotFetched",
      message: "Could not fetch logs for function execution 'fn-exec-1': [unavailable] try later",
      context: {
        workflowExecutionId: "execution-1",
        functionExecutionId: "fn-exec-1",
        error: { code: "RPC_UNAVAILABLE", message: "[unavailable] try later" },
      },
    };
    expect(read.warnings).toMatchObject([warning]);
    expect(detail.warnings).toEqual(read.warnings);
    const waited = await collectWarnings(() => wait());
    expect(waited.warnings).toMatchObject([warning]);
    expect(waited.value.warnings).toEqual(waited.warnings);
    expect(stderr.output).toBe("");
  });

  test.each([
    { failure: "the signal aborts", aborts: true },
    { failure: "a failure that is not a request failure occurs", aborts: false },
  ])(
    "rejects, recording no warning, when $failure during a job's log lookup",
    async ({ aborts }) => {
      const controller = new AbortController();
      const reason = new Error("stopped");
      const deps = fakeCliDeps({
        client: mockOperatorClient({
          getWorkflowExecution: {
            execution: execution(WorkflowExecution_Status.SUCCESS, [runningJob]),
          },
          getFunctionExecution: () => {
            if (!aborts) return Promise.reject(reason);
            controller.abort(reason);
            return Promise.reject(new ConnectError("the operation was aborted", Code.Canceled));
          },
        }),
      });

      const error = await collectWarnings(() =>
        getWorkflowExecutionWith(deps, {
          executionId: "execution-1",
          logs: true,
          signal: controller.signal,
        }),
      ).catch((rejected: unknown) => rejected);

      expect(error).toBe(reason);
      expect(errorToJson(error).error.context).toBeUndefined();
    },
  );

  test.each([
    { name: "executions <id> --logs", command: executionsCommand, argv: ["--logs"] },
    {
      name: "executions <id> --wait --logs",
      command: executionsCommand,
      argv: ["--wait", "--logs"],
    },
    { name: "wait <id> --logs", command: waitCommand, argv: ["--logs"] },
  ])(
    "$name prints the warning of a log lookup and returns it in its JSON output",
    async ({ command, argv }) => {
      using stderr = captureStderr();
      using stdout = captureStdout();
      using _json = jsonMode();
      const client = mockOperatorClient({
        getWorkflowExecution: {
          execution: execution(WorkflowExecution_Status.SUCCESS, [runningJob]),
        },
        getFunctionExecution: () => Promise.reject(new ConnectError("try later", Code.Unavailable)),
      });
      const message =
        "Could not fetch logs for function execution 'fn-exec-1': [unavailable] try later";

      await runCommand(command, ["execution-1", "--interval", "1ms", ...argv], {
        deps: fakeCliDeps({ client }),
      });

      expect(stripVTControlCharacters(stderr.output)).toContain(message);
      expect(JSON.parse(stdout.output)).toMatchObject({
        warnings: [{ type: "workflowLogsNotFetched", message }],
      });
      expect(client.getWorkflowExecution).toHaveBeenLastCalledWith(
        expect.objectContaining({ executionId: "execution-1" }),
      );
    },
  );

  test("passes the signal and progress callback of wait() to the wait", async () => {
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: { execution: execution(WorkflowExecution_Status.SUCCESS) },
      }),
    });
    const { wait } = await getWorkflowExecutionWith(deps, {
      executionId: "execution-1",
      until: "success",
    });
    const events: string[] = [];

    await wait({ onProgress: (event) => events.push(event.type) });

    expect(events).toEqual(["statusChanged", "polled"]);
    await expect(wait({ signal: AbortSignal.abort("stopped") })).rejects.toBe("stopped");
  });

  test("rejects wait() with the reason of a signal that aborts while the execution loads after the wait", async () => {
    const controller = new AbortController();
    const succeeded = { execution: execution(WorkflowExecution_Status.SUCCESS) };
    const client = mockOperatorClient({ getWorkflowExecution: succeeded });
    const { wait } = await getWorkflowExecutionWith(fakeCliDeps({ client }), {
      executionId: "execution-1",
      until: "success",
    });
    client.getWorkflowExecution
      .mockResolvedValueOnce(succeeded)
      .mockImplementationOnce(async (_request, options) => {
        controller.abort("stopped");
        if (options?.signal?.aborted) {
          throw new ConnectError("the operation was aborted", Code.Canceled);
        }
        return succeeded;
      });

    await expect(wait({ signal: controller.signal })).rejects.toBe("stopped");
    expect(client.getWorkflowExecution).toHaveBeenLastCalledWith(expect.anything(), {
      signal: controller.signal,
    });
  });
});

describe("printExecutionWithLogs", () => {
  const base = {
    id: "execution-1",
    workflowName: "my-workflow",
    status: "RUNNING",
    jobExecutions: 1,
    startedAt: null,
    finishedAt: null,
  };
  const job = {
    id: "job-1",
    kind: { type: "jobFunction" as const, name: "main" },
    position: null,
    status: "RUNNING",
    executionId: "fn-exec-1",
    startedAt: null,
    finishedAt: null,
  };

  test("prints each structured entry once", () => {
    using stderr = captureStderr();

    printExecutionWithLogs({
      ...base,
      jobDetails: [
        {
          ...job,
          logs: "step 1\n\n    continued\n",
          logEntries: [
            {
              message: "step 1\n\n    continued\n",
              severity: "INFO",
              timestamp: new Date("2026-09-05T00:00:00Z"),
              source: "USER",
            },
          ],
        },
      ],
    });

    const plain = stripVTControlCharacters(stderr.output);
    expect(plain).toContain("--- main ---\n  ID: job-1\n");
    expect(plain).toContain(
      "    2026-09-05T00:00:00.000Z [INFO] step 1\n    \n        continued\n    \n",
    );
    expect(plain.match(/step 1/g)).toHaveLength(1);
  });

  test("heads a job of an unknown kind with its id alone", () => {
    using stderr = captureStderr();

    printExecutionWithLogs({
      ...base,
      jobDetails: [{ ...job, id: "job-9", kind: { type: "unknown" } }],
    });

    expect(stripVTControlCharacters(stderr.output)).toContain("--- job-9 ---\n  Status: RUNNING\n");
  });

  test("marks entries the Platform wrote apart from the job's own output", () => {
    using stderr = captureStderr();

    printExecutionWithLogs({
      ...base,
      jobDetails: [
        {
          ...job,
          logs: "step 1\nruns close to the limit\nmove long work elsewhere",
          logEntries: [
            {
              message: "step 1",
              severity: "INFO",
              timestamp: new Date("2026-09-05T00:00:00Z"),
              source: "USER",
            },
            {
              message: "runs close to the limit\nmove long work elsewhere",
              severity: "WARNING",
              timestamp: new Date("2026-09-05T00:00:01Z"),
              source: "PLATFORM",
            },
          ],
        },
      ],
    });

    const plain = stripVTControlCharacters(stderr.output);
    expect(plain).toContain("2026-09-05T00:00:00.000Z [INFO] step 1\n");
    expect(plain).toContain(
      "    2026-09-05T00:00:01.000Z [WARNING] [PLATFORM] runs close to the limit\n    [PLATFORM] move long work elsewhere\n",
    );
  });
});

interface ExecutionFixture {
  id: string;
  startedAt?: string;
  finishedAt?: string;
}

function mockWorkflowClient(
  executionsByWorkflow: Record<string, ExecutionFixture[] | ConnectError>,
) {
  const client = mockOperatorClient({
    listWorkflows: async () => ({
      workflows: Object.keys(executionsByWorkflow).map(
        (name): MessageInitShape<typeof WorkflowSchema> => ({ name }),
      ),
      nextPageToken: "",
    }),
    listWorkflowExecutions: async (request) => {
      const workflowName = request.workflowName ?? "";
      if (workflowName === "") {
        throw new ConnectError(
          "validation error: workflow_name: does not match regex pattern",
          Code.InvalidArgument,
        );
      }
      const created = executionsByWorkflow[workflowName];
      if (created === undefined) {
        throw new ConnectError(`workflow '${workflowName}' not found`, Code.NotFound);
      }
      if (created instanceof ConnectError) throw created;
      const ordered = request.pageDirection === PageDirection.ASC ? created : created.toReversed();
      const offset = Number(request.pageToken || 0);
      const end = offset + (request.pageSize || ordered.length);
      return {
        executions: ordered.slice(offset, end).map(({ id, startedAt, finishedAt }) =>
          create(
            WorkflowExecutionSchema,
            omitUndefined({
              id,
              workflowName,
              status: startedAt
                ? WorkflowExecution_Status.SUCCESS
                : finishedAt
                  ? WorkflowExecution_Status.CANCELED
                  : WorkflowExecution_Status.PENDING,
              startedAt: startedAt ? timestampFromDate(new Date(startedAt)) : undefined,
              finishedAt: finishedAt ? timestampFromDate(new Date(finishedAt)) : undefined,
            }),
          ),
        ),
        nextPageToken: end < ordered.length ? String(end) : "",
      };
    },
  });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  return { client, deps: fakeCliDeps({ client }) };
}

// Each list is in creation order, oldest first.
const executionsByWorkflow = {
  "wf-a": [
    { id: "a1", startedAt: "2026-11-01T10:30:00Z" },
    { id: "a2", startedAt: "2026-11-01T10:20:00Z" },
    { id: "a3" },
  ],
  "wf-b": [
    { id: "b1", startedAt: "2026-11-01T10:10:00Z" },
    { id: "b2", startedAt: "2026-11-01T10:25:00Z" },
  ],
  "wf-empty": [],
};

describe("listWorkflowExecutions", () => {
  test("lists the executions of every workflow when no workflow is given", async () => {
    const {
      client: { listWorkflowExecutions: listRequest },
      deps,
    } = mockWorkflowClient(executionsByWorkflow);

    const executions = await listWorkflowExecutionsWith(deps);

    expect(executions.map((e) => e.id)).toEqual(["a3", "b2", "a2", "a1", "b1"]);
    expect(new Set(listRequest.mock.calls.map(([request]) => request.workflowName))).toEqual(
      new Set(["wf-a", "wf-b", "wf-empty"]),
    );
  });

  test("cuts the merged executions at the limit", async () => {
    const {
      client: { listWorkflowExecutions: listRequest },
      deps,
    } = mockWorkflowClient(executionsByWorkflow);

    const executions = await listWorkflowExecutionsWith(deps, { limit: 2 });

    expect(executions.map((e) => e.id)).toEqual(["a3", "b2"]);
    for (const [request] of listRequest.mock.calls) {
      expect(request.pageSize).toBeLessThanOrEqual(2);
    }
  });

  test.each<{
    name: string;
    workflows: Record<string, ExecutionFixture[]>;
    limit?: number;
    expected: string[];
  }>([
    {
      name: "the oldest executions first across workflows",
      workflows: executionsByWorkflow,
      expected: ["b1", "b2", "a1", "a2", "a3"],
    },
    {
      name: "an execution that has neither started nor finished after the others",
      workflows: {
        "wf-queued": [{ id: "q1" }],
        "wf-a": [{ id: "a1", startedAt: "2026-11-01T10:30:00Z" }],
      },
      limit: 1,
      expected: ["a1"],
    },
    {
      name: "an execution that finished without starting by its finish time",
      workflows: {
        "wf-a": [
          { id: "a-canceled", finishedAt: "2026-11-01T08:30:00Z" },
          { id: "a-early", startedAt: "2026-11-01T09:00:00Z" },
        ],
        "wf-b": [
          { id: "b1", startedAt: "2026-11-01T10:00:00Z" },
          { id: "b2", startedAt: "2026-11-01T11:00:00Z" },
        ],
        "wf-c": [
          { id: "c1", startedAt: "2026-11-01T08:00:00Z", finishedAt: "2026-11-01T09:30:00Z" },
        ],
      },
      limit: 3,
      expected: ["c1", "a-canceled", "a-early"],
    },
  ])("lists $name with asc order", async ({ workflows, limit, expected }) => {
    const { deps } = mockWorkflowClient(workflows);

    const executions = await listWorkflowExecutionsWith(deps, { order: "asc", limit });

    expect(executions.map((e) => e.id)).toEqual(expected);
  });

  test("sends the status filter with each workflow's request", async () => {
    const {
      client: { listWorkflowExecutions: listRequest },
      deps,
    } = mockWorkflowClient(executionsByWorkflow);

    await listWorkflowExecutionsWith(deps, { status: "RUNNING" });

    expect(listRequest).toHaveBeenCalledTimes(3);
    for (const [request] of listRequest.mock.calls) {
      expect(request.filter?.and?.[0]?.condition).toMatchObject({
        field: "status",
        value: { kind: { case: "numberValue", value: WorkflowExecution_Status.RUNNING } },
      });
    }
  });

  test("skips a workflow that is deleted while listing", async () => {
    const { deps } = mockWorkflowClient({
      ...executionsByWorkflow,
      "wf-gone": new ConnectError("workflow 'wf-gone' not found", Code.NotFound),
    });

    const executions = await listWorkflowExecutionsWith(deps);

    expect(executions.map((e) => e.id)).toEqual(["a3", "b2", "a2", "a1", "b1"]);
  });

  test("fails when a workflow's executions cannot be listed", async () => {
    const { deps } = mockWorkflowClient({
      ...executionsByWorkflow,
      "wf-b": new ConnectError("try later", Code.Unavailable),
    });

    await expect(listWorkflowExecutionsWith(deps)).rejects.toThrow("try later");
  });

  test("queries only the given workflow", async () => {
    const {
      client: { listWorkflows, listWorkflowExecutions: listRequest },
      deps,
    } = mockWorkflowClient(executionsByWorkflow);

    const executions = await listWorkflowExecutionsWith(deps, { workflow: { name: "wf-a" } });

    expect(executions.map((e) => e.id)).toEqual(["a3", "a2", "a1"]);
    expect(listWorkflows).not.toHaveBeenCalled();
    expect(listRequest.mock.calls.map(([request]) => request.workflowName)).toEqual(["wf-a"]);
  });
});

describe("executionsCommand", () => {
  test("lists the executions of every workflow without --workflow-name", async () => {
    const { deps } = mockWorkflowClient(executionsByWorkflow);
    using stdout = captureStdout();
    using _json = jsonMode();

    const result = await runCommand(executionsCommand, [], { deps });

    expect(result.success).toBe(true);
    expect((JSON.parse(stdout.output) as { id: string }[]).map((e) => e.id)).toEqual([
      "a3",
      "b2",
      "a2",
      "a1",
      "b1",
    ]);
  });

  test("rejects a workflow name the platform rejects", async () => {
    const result = await runCommand(executionsCommand, ["--workflow-name", "My_Workflow"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
    );
  });
});
