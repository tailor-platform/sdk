import * as crypto from "node:crypto";
import * as vm from "node:vm";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockOperatorClient, withSendGate } from "#/cli/test-helpers/operator-client";
import { matchesStatusFilter } from "#/cli/test-helpers/status-filter";
import { activeWorkflowExecutionFilter } from "#/cli/workflow/temporary-workflow";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import { writeMetadataLabelsDirect } from "../label";
import {
  executeMigrationAsWorkflow,
  MIGRATION_SCRIPT_STARTED_LOG,
  migrationWorkflowResourceName,
  readMigrationRunStatus,
  settlingResolution,
  type LongRunningMigrationOptions,
} from "./migration-workflow";
import type { OperatorClient } from "#/cli/platform/client";
import type { MigrationCommandContext } from "#/cli/tailordb/migrate/hints";
import type * as LoggerModule from "#/cli/ui/logger";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { AuthInvoker } from "@tailor-platform/tailor-proto/auth_resource_pb";
import type { CreateFunctionRegistryInfoSchema } from "@tailor-platform/tailor-proto/function_registry_pb";
import type {
  WorkflowExecutionSchema,
  WorkflowJobExecutionSchema,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
  styles: { bold: (s: string) => s },
  redactSecrets: (s: string) => s,
}));

vi.mock("../label", async (importOriginal) => ({
  ...(await importOriginal()),
  writeMetadataLabelsDirect: vi.fn(),
}));

const invoker = { namespace: "auth", machineUserName: "migrator" } as AuthInvoker;

interface MockClientOptions {
  statuses?: WorkflowExecution_Status[];
  logs?: string;
  /** Structured error the migration script threw, as the platform reports it. */
  errorMessage?: string;
  /** Execution result, which carries the failure reason when error info is absent. */
  executionResult?: string;
  failOn?: string;
  failWith?: Error;
  /** Workflow left behind by an earlier interrupted run of the same migration. */
  leftoverWorkflowId?: string;
  /** Executions of the leftover workflow, newest first. */
  leftoverExecutions?: MessageInitShape<typeof WorkflowExecutionSchema>[];
  /** Makes starting the run fail, after the platform created its execution or before. */
  startFailure?: { error: Error; afterCreating: boolean };
  /** Executions of the migration's workflow name that exist before this run starts. */
  priorExecutionIds?: string[];
  /** Errors the execution listing rejects with, in order, once the start has failed. */
  listFailuresAfterStart?: Error[];
}

function createMockClient(options: MockClientOptions = {}) {
  const statuses = options.statuses ?? [WorkflowExecution_Status.SUCCESS];
  const calls: string[] = [];
  let statusIndex = 0;
  let workflowExists = options.leftoverWorkflowId !== undefined;
  let startAttempted = false;
  const executions = [...(options.leftoverExecutions ?? [])];
  const priorExecutions = (options.priorExecutionIds ?? []).map(
    (id): MessageInitShape<typeof WorkflowExecutionSchema> => ({
      id,
      status: WorkflowExecution_Status.SUCCESS,
    }),
  );
  const pendingListFailures = [...(options.listFailuresAfterStart ?? [])];

  const record = <T>(name: string, value: T) => {
    calls.push(name);
    if (options.failOn === name) {
      return Promise.reject(options.failWith ?? new Error(`${name} failed`));
    }
    return Promise.resolve(value);
  };

  const client = mockOperatorClient({
    getWorkflowByName: () => {
      calls.push("getWorkflowByName");
      if (options.leftoverWorkflowId === undefined) {
        return Promise.reject(new ConnectError("not found", Code.NotFound));
      }
      return Promise.resolve({ workflow: { id: options.leftoverWorkflowId } });
    },
    createFunctionRegistry: () => record("createFunctionRegistry", {}),
    createWorkflowJobFunction: () =>
      record("createWorkflowJobFunction", { jobFunction: { version: 1n } }),
    createWorkflow: () => {
      const created = record("createWorkflow", { workflow: { id: "wf-1" } });
      if (options.failOn !== "createWorkflow") workflowExists = true;
      return created;
    },
    startWorkflow: () => {
      calls.push("startWorkflow");
      startAttempted = true;
      const failure = options.startFailure;
      if (failure && !failure.afterCreating) return Promise.reject(failure.error);
      executions.unshift({ id: "exec-1", status: WorkflowExecution_Status.PENDING });
      if (failure) return Promise.reject(failure.error);
      return Promise.resolve({ executionId: "exec-1" });
    },
    listWorkflowExecutions: (request) => {
      calls.push("listWorkflowExecutions");
      const failure = startAttempted ? pendingListFailures.shift() : undefined;
      if (failure) return Promise.reject(failure);
      if (!workflowExists) return Promise.reject(new ConnectError("not found", Code.NotFound));
      return Promise.resolve({
        executions: [...executions, ...priorExecutions].filter((execution) =>
          matchesStatusFilter(
            request.filter,
            execution.status ?? WorkflowExecution_Status.UNSPECIFIED,
          ),
        ),
        nextPageToken: "",
      });
    },
    getWorkflowExecution: () => {
      calls.push("getWorkflowExecution");
      const status = statuses[Math.min(statusIndex, statuses.length - 1)]!;
      statusIndex++;
      return Promise.resolve({
        execution: {
          status,
          jobExecutions: [{ executionId: "fn-1" }],
        },
      });
    },
    getFunctionExecution: () =>
      Promise.resolve({
        execution: {
          logEntries: (options.logs ?? "")
            .split("\n")
            .filter(Boolean)
            .map((message) => ({ message })),
          error: options.errorMessage ? { message: options.errorMessage } : undefined,
          result: options.executionResult ?? "",
        },
      }),
    deleteWorkflow: () => {
      const deleted = record("deleteWorkflow", {});
      if (options.failOn !== "deleteWorkflow") executions.length = 0;
      return deleted;
    },
    deleteWorkflowJobFunction: () => record("deleteWorkflowJobFunction", {}),
    deleteFunctionRegistry: () => record("deleteFunctionRegistry", {}),
  });

  return { client, calls };
}

function deletesAfter(calls: readonly string[], marker: string): string[] {
  expect(calls).toContain(marker);
  return calls.slice(calls.indexOf(marker)).filter((call) => call.startsWith("delete"));
}

type Recording = Pick<LongRunningMigrationOptions, "onBeforeStart" | "onExecutionStarted">;

const recordsNothing: Recording = {
  onBeforeStart: async () => {},
  onExecutionStarted: async () => {},
};

function run(
  client: OperatorClient,
  maintenanceMode = true,
  recording: Partial<Recording> = {},
  commandContext: MigrationCommandContext = {},
) {
  return executeMigrationAsWorkflow({
    client,
    workspaceId: "ws-1",
    code: "// bundled",
    namespace: "tailordb",
    migrationNumber: 3,
    invoker,
    owner: { kind: "application", name: "my-app", id: "app-1" },
    maintenanceMode,
    pollIntervalMs: 0,
    commandContext,
    ...recordsNothing,
    ...recording,
  });
}

function runWithSignal(client: OperatorClient, signal: AbortSignal) {
  return executeMigrationAsWorkflow({
    client,
    workspaceId: "ws-1",
    code: "// bundled",
    namespace: "tailordb",
    migrationNumber: 3,
    invoker,
    owner: { kind: "application", name: "my-app", id: "app-1" },
    maintenanceMode: true,
    pollIntervalMs: 0,
    commandContext: {},
    ...recordsNothing,
    signal,
  });
}

const deployContext: MigrationCommandContext = {
  configPath: "custom.config.ts",
  contextArgs: ["--workspace-id=ws-1", "--profile=staging"],
};

describe("migrationWorkflowResourceName", () => {
  test("pads the migration number so the name is stable per migration", () => {
    expect(migrationWorkflowResourceName("tailordb", 3)).toBe("tailordb-migration--tailordb--0003");
  });
});

describe("executeMigrationAsWorkflow", () => {
  beforeEach(() => {
    vi.mocked(logger.warn).mockClear();
    vi.mocked(writeMetadataLabelsDirect).mockClear();
  });

  test("registers and starts the temporary resources, and keeps them once the run finished", async () => {
    const { client, calls } = createMockClient();

    const result = await run(client);

    expect(result.success).toBe(true);
    expect(calls).toEqual([
      // No leftovers, so the reclaim sweep only probes for a stale workflow.
      "listWorkflowExecutions",
      "getWorkflowByName",
      "deleteWorkflowJobFunction",
      "deleteFunctionRegistry",
      "createFunctionRegistry",
      "createWorkflowJobFunction",
      "createWorkflow",
      "listWorkflowExecutions",
      "startWorkflow",
      "getWorkflowExecution",
    ]);
    expect(client.createWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowName: "tailordb-migration--tailordb--0003",
        mainJobFunctionName: "tailordb-migration--tailordb--0003",
        jobFunctions: { "tailordb-migration--tailordb--0003": 1n },
      }),
    );
  });

  test("records the run once leftovers are reclaimed and before it creates the run, and its execution once started", async () => {
    const { client, calls } = createMockClient({ leftoverWorkflowId: "stale-wf" });
    const onBeforeStart = vi.fn(async () => {
      calls.push("onBeforeStart");
    });
    const onExecutionStarted = vi.fn(async (executionId: string) => {
      calls.push(`onExecutionStarted:${executionId}`);
    });

    await run(client, true, { onBeforeStart, onExecutionStarted });

    expect(calls.indexOf("deleteWorkflow")).toBeLessThan(calls.indexOf("onBeforeStart"));
    expect(calls.indexOf("onBeforeStart")).toBeLessThan(calls.indexOf("createFunctionRegistry"));
    expect(calls.indexOf("startWorkflow")).toBeLessThan(calls.indexOf("onExecutionStarted:exec-1"));
    expect(calls.indexOf("onExecutionStarted:exec-1")).toBeLessThan(
      calls.indexOf("getWorkflowExecution"),
    );
  });

  test("records nothing while an earlier run of the migration is still running", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "stale-wf",
      leftoverExecutions: [{ id: "exec-0", status: WorkflowExecution_Status.RUNNING }],
    });
    const onBeforeStart = vi.fn(async () => {});

    await expect(run(client, true, { onBeforeStart })).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
    });
    expect(onBeforeStart).not.toHaveBeenCalled();
  });

  test("looks for the earlier run among the executions that have not finished", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "stale-wf",
      leftoverExecutions: [{ id: "exec-0", status: WorkflowExecution_Status.RUNNING }],
    });

    await expect(run(client, true)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
    });

    expect(client.listWorkflowExecutions).toHaveBeenCalledWith(
      expect.objectContaining({ pageSize: 1, filter: activeWorkflowExecutionFilter() }),
    );
  });

  test("records the execution a start with a lost response created", async () => {
    const { client } = createMockClient({
      startFailure: { error: new ConnectError("lost", Code.Unavailable), afterCreating: true },
    });
    const onExecutionStarted = vi.fn(async () => {});

    await run(client, true, { onExecutionStarted });

    expect(onExecutionStarted).toHaveBeenCalledWith("exec-1");
  });

  test("reports a run whose execution it could not record as one whose outcome is unknown", async () => {
    const { client, calls } = createMockClient();
    const rejected = new ConnectError("label write rejected", Code.Unavailable);

    await expect(
      run(client, true, { onExecutionStarted: () => Promise.reject(rejected) }),
    ).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      context: expect.objectContaining({ executionId: "exec-1" }),
      cause: rejected,
    });
    expect(calls).not.toContain("getWorkflowExecution");
    expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
  });

  test("keeps the temporary resources of a failed run", async () => {
    const { client, calls } = createMockClient({ statuses: [WorkflowExecution_Status.FAILED] });

    const result = await run(client);

    expect(result.success).toBe(false);
    expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
  });

  test("polls until the execution reaches a terminal status", async () => {
    const { client } = createMockClient({
      statuses: [
        WorkflowExecution_Status.PENDING,
        WorkflowExecution_Status.RUNNING,
        WorkflowExecution_Status.SUCCESS,
      ],
    });

    const result = await run(client);

    expect(result.success).toBe(true);
    expect(client.getWorkflowExecution).toHaveBeenCalledTimes(3);
  });

  test("keeps the workflow when the execution disappears while polling", async () => {
    const { client, calls } = createMockClient();
    client.getWorkflowExecution.mockRejectedValueOnce(
      new ConnectError("workspace not found or can not be accessed", Code.NotFound),
    );

    await expect(run(client)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      message: expect.stringContaining(
        "Migration workflow execution 'exec-1' not found. [not_found] workspace not found or can not be accessed",
      ),
      cause: expect.objectContaining({
        code: "WORKFLOW_EXECUTION_NOT_FOUND",
        context: { executionId: "exec-1" },
      }),
    });
    expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
  });

  test.each([
    [true, true],
    [false, false],
  ])(
    "mentions maintenance mode when the outcome is unknown only if it is on (%s)",
    async (maintenanceMode, mentioned) => {
      const { client } = createMockClient();
      client.getWorkflowExecution.mockResolvedValueOnce(omitUndefined({ execution: undefined }));

      const error: unknown = await run(client, maintenanceMode).catch(
        (rejection: unknown) => rejection,
      );

      expect(error).toMatchObject({ code: "MIGRATION_OUTCOME_UNKNOWN" });
      expect((error as { suggestion?: string }).suggestion?.includes("maintenance mode")).toBe(
        mentioned,
      );
    },
  );

  test("keeps polling through a transient error", async () => {
    const { client } = createMockClient();
    client.getWorkflowExecution.mockRejectedValueOnce(
      new ConnectError("unavailable", Code.Unavailable),
    );

    const result = await run(client);

    expect(result.success).toBe(true);
    expect(client.getWorkflowExecution).toHaveBeenCalledTimes(2);
  });

  test("keeps the workflow when polling fails with an error that is not transient", async () => {
    const { client, calls } = createMockClient();
    const lost = new ConnectError("lost", Code.Internal);
    client.getWorkflowExecution.mockRejectedValueOnce(lost);

    await expect(run(client)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      message: expect.stringContaining("tailordb/0003"),
      context: expect.objectContaining({ executionId: "exec-1" }),
      cause: lost,
    });
    expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
  });

  test("stops waiting for the run when the signal aborts, keeping the workflow as an unknown outcome the abort caused", async () => {
    const { client, calls } = createMockClient({
      statuses: [WorkflowExecution_Status.RUNNING, WorkflowExecution_Status.SUCCESS],
    });
    const controller = new AbortController();
    const reason = new Error("stop");
    const poll = assertDefined(client.getWorkflowExecution.getMockImplementation(), "poll mock");
    client.getWorkflowExecution.mockImplementation(async (...args) => {
      controller.abort(reason);
      return await poll(...args);
    });

    const error: unknown = await runWithSignal(client, controller.signal).catch(
      (rejection: unknown) => rejection,
    );

    expect(error).toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      context: expect.objectContaining({ executionId: "exec-1" }),
      cause: reason,
    });
    expect(client.getWorkflowExecution).toHaveBeenCalledTimes(1);
    expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
  });

  test("starts no run when the signal aborts while it creates the workflow, removing what it created", async () => {
    const { client, calls } = createMockClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    const create = assertDefined(client.createWorkflow.getMockImplementation(), "create mock");
    client.createWorkflow.mockImplementation(async (...args) => {
      controller.abort(reason);
      return await create(...args);
    });

    await expect(runWithSignal(client, controller.signal)).rejects.toBe(reason);
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(deletesAfter(calls, "createWorkflow")).toContain("deleteWorkflow");
  });

  test("starts no run when the signal aborts while the start waits to be sent, removing what it created", async () => {
    const { client, calls } = createMockClient();
    const controller = new AbortController();
    const reason = new Error("stop");
    const sending = withSendGate(client, (method) => {
      if (method === "startWorkflow") controller.abort(reason);
    });

    await expect(runWithSignal(sending, controller.signal)).rejects.toBe(reason);
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(deletesAfter(calls, "createWorkflow")).toContain("deleteWorkflow");
  });

  test("reports failure with the logs of the failed execution", async () => {
    const { client } = createMockClient({
      statuses: [WorkflowExecution_Status.FAILED],
      logs: "INFO starting\nERROR relation does not exist",
    });

    const result = await run(client);

    expect(result.success).toBe(false);
    expect(result.logs).toContain("relation does not exist");
    expect(result.error).toContain("relation does not exist");
  });

  test("reports the error the migration script threw rather than a log line", async () => {
    const { client } = createMockClient({
      statuses: [WorkflowExecution_Status.FAILED],
      logs: "INFO backfilling users",
      errorMessage: "simulated migration failure",
    });

    const result = await run(client);

    expect(result.success).toBe(false);
    // Without this the caller only sees a generic "workflow execution failed",
    // because the thrown error never reaches the job logs.
    expect(result.error).toBe("simulated migration failure");
  });

  test("falls back to the execution result when no structured error is reported", async () => {
    const { client } = createMockClient({
      statuses: [WorkflowExecution_Status.FAILED],
      executionResult: "constraint violation on users.email",
    });

    const result = await run(client);

    expect(result.success).toBe(false);
    expect(result.error).toBe("constraint violation on users.email");
  });

  test("reports failure when the execution is canceled", async () => {
    const { client } = createMockClient({
      statuses: [WorkflowExecution_Status.CANCELED],
      logs: "INFO backfilling users",
    });

    const result = await run(client);

    expect(result.success).toBe(false);
    expect(result.logs).toBe("INFO backfilling users");
    expect(result.error).toBe("Migration workflow execution was canceled.");
  });

  test("reports success from the execution status when its logs cannot be read", async () => {
    const { client } = createMockClient();
    client.getFunctionExecution.mockRejectedValue(new ConnectError("lost", Code.Internal));

    const result = await run(client);

    expect(result).toEqual({ success: true, logs: "" });
  });

  test("reports failure from the execution status when its logs cannot be read", async () => {
    const { client } = createMockClient({
      statuses: [WorkflowExecution_Status.FAILED],
    });
    client.getFunctionExecution.mockRejectedValue(new ConnectError("lost", Code.Internal));

    const result = await run(client);

    expect(result).toEqual({
      success: false,
      logs: "",
      error: "Migration workflow execution failed.",
    });
  });

  test.each(
    [Code.InvalidArgument, Code.NotFound, Code.PermissionDenied, Code.Unauthenticated].map(
      (code) => ({ code, codeName: Code[code] }),
    ),
  )("tears the run down when the platform refuses to start it with $codeName", async ({ code }) => {
    const error = new ConnectError("refused", code);
    const { client, calls } = createMockClient({
      startFailure: { error, afterCreating: false },
    });

    await expect(run(client)).rejects.toBe(error);
    expect(calls.slice(calls.indexOf("startWorkflow"))).not.toContain("listWorkflowExecutions");
    expect(deletesAfter(calls, "startWorkflow")).toEqual([
      "deleteWorkflow",
      "deleteWorkflowJobFunction",
      "deleteFunctionRegistry",
    ]);
  });

  test.each([
    {
      name: "no execution is listed",
      options: {},
      message: "Could not confirm whether migration tailordb/0003 started: [unavailable] lost",
    },
    {
      name: "the executions cannot be listed",
      options: { listFailuresAfterStart: [new ConnectError("denied", Code.PermissionDenied)] },
      message:
        "Could not confirm whether migration tailordb/0003 started: [unavailable] lost\nListing its executions failed: [permission_denied] denied",
    },
  ])(
    "keeps the workflow when a start fails ambiguously and $name",
    async ({ options, message }) => {
      const lost = new ConnectError("lost", Code.Unavailable);
      const { client, calls } = createMockClient({
        ...options,
        startFailure: { error: lost, afterCreating: false },
      });

      await expect(run(client)).rejects.toMatchObject({
        code: "MIGRATION_OUTCOME_UNKNOWN",
        message,
        suggestion: expect.stringContaining(
          "Run `tailor workflow executions --workflow-name tailordb-migration--tailordb--0003` until",
        ),
        cause: lost,
      });
      expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
    },
  );

  test("gives up on the lookup after five failures and reports the last one", async () => {
    const lost = new ConnectError("lost", Code.Unavailable);
    const { client, calls } = createMockClient({
      startFailure: { error: lost, afterCreating: true },
      listFailuresAfterStart: [
        ...Array.from({ length: 4 }, () => new ConnectError("busy", Code.Unavailable)),
        new ConnectError("still busy", Code.Unavailable),
      ],
    });

    await expect(run(client)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      message:
        "Could not confirm whether migration tailordb/0003 started: [unavailable] lost\nListing its executions failed: [unavailable] still busy",
      cause: lost,
    });
    // The earlier-run check and the listing before the start, then five lookups.
    expect(client.listWorkflowExecutions).toHaveBeenCalledTimes(7);
    expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
  });

  test("leaves out a lookup failure that a later lookup superseded", async () => {
    const lost = new ConnectError("lost", Code.Unavailable);
    const { client } = createMockClient({
      startFailure: { error: lost, afterCreating: false },
      listFailuresAfterStart: [
        new ConnectError("first", Code.Unavailable),
        new ConnectError("second", Code.Unavailable),
      ],
    });

    await expect(run(client)).rejects.toMatchObject({
      message: "Could not confirm whether migration tailordb/0003 started: [unavailable] lost",
    });
    expect(client.listWorkflowExecutions).toHaveBeenCalledTimes(7);
  });

  test("names both ways to settle the recorded run once its outcome is known", async () => {
    const { client } = createMockClient({
      startFailure: { error: new ConnectError("lost", Code.Unavailable), afterCreating: false },
    });

    await expect(run(client, true, {}, deployContext)).rejects.toMatchObject({
      suggestion: expect.stringMatching(
        /^Run `tailor workflow executions --workflow-name tailordb-migration--tailordb--0003 --workspace-id=ws-1 --profile=staging` until .*succeeded, run `tailor tailordb migration resolve --complete --namespace tailordb --config=custom\.config\.ts --workspace-id=ws-1 --profile=staging`; otherwise run `tailor tailordb migration resolve --rollback --namespace tailordb --config=custom\.config\.ts --workspace-id=ws-1 --profile=staging`\. Deploys stop before changing anything until then\./,
      ),
    });
  });

  test("names both checkpoints to sync to for an earlier run it did not record", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "stale-wf",
      leftoverExecutions: [{ id: "exec-0", status: WorkflowExecution_Status.RUNNING }],
    });

    await expect(run(client, true, {}, deployContext)).rejects.toMatchObject({
      suggestion: expect.stringMatching(
        /succeeded, run `tailor tailordb migration sync 0003 --namespace tailordb --config=custom\.config\.ts --workspace-id=ws-1 --profile=staging`; otherwise run `tailor tailordb migration sync 0002 --namespace tailordb --config=custom\.config\.ts --workspace-id=ws-1 --profile=staging`\./,
      ),
    });
  });

  test("warns against deploying before the sync for an earlier run it did not record", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "stale-wf",
      leftoverExecutions: [{ id: "exec-0", status: WorkflowExecution_Status.RUNNING }],
    });

    await expect(run(client)).rejects.toMatchObject({
      suggestion: expect.stringContaining(
        "Do not deploy before running sync, even with `schemaCheck: false` / `--no-schema-check` to skip the drift check: the deploy may run the `main` script again even if the execution succeeded.",
      ),
    });
  });

  test("refuses to replace a leftover workflow when its executions cannot be listed", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "stale-wf",
      leftoverExecutions: [{ id: "exec-0", status: WorkflowExecution_Status.RUNNING }],
    });
    const lost = new ConnectError("lost", Code.Unavailable);
    client.listWorkflowExecutions.mockRejectedValueOnce(lost);

    await expect(run(client)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      message: expect.stringContaining("tailordb/0003"),
      cause: lost,
    });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
  });

  test("refuses to replace a leftover workflow whose execution is still running", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "stale-wf",
      leftoverExecutions: [{ id: "exec-0", status: WorkflowExecution_Status.RUNNING }],
    });

    await expect(run(client)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      message: expect.stringContaining("exec-0"),
      context: expect.objectContaining({ executionId: "exec-0" }),
    });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
  });

  test.each([
    { name: "Unavailable", error: new ConnectError("lost", Code.Unavailable) },
    { name: "DeadlineExceeded", error: new ConnectError("lost", Code.DeadlineExceeded) },
    { name: "Internal", error: new ConnectError("lost", Code.Internal) },
    { name: "a dropped connection", error: new TypeError("fetch failed") },
  ])(
    "waits for the execution that a start with a lost response created ($name)",
    async ({ error }) => {
      const { client, calls } = createMockClient({
        startFailure: { error, afterCreating: true },
      });

      const result = await run(client);

      expect(result.success).toBe(true);
      expect(client.getWorkflowExecution).toHaveBeenCalledWith(
        expect.objectContaining({ executionId: "exec-1" }),
      );
      expect(deletesAfter(calls, "startWorkflow")).toEqual([]);
    },
  );

  test("looks for the execution again when the lookup fails with a transient error", async () => {
    const { client } = createMockClient({
      startFailure: { error: new ConnectError("lost", Code.Unavailable), afterCreating: true },
      listFailuresAfterStart: [
        new ConnectError("busy", Code.Unavailable),
        new ConnectError("busy", Code.ResourceExhausted),
      ],
    });

    const result = await run(client);

    expect(result.success).toBe(true);
    // The earlier-run check and the listing before the start, then three lookups.
    expect(client.listWorkflowExecutions).toHaveBeenCalledTimes(5);
  });

  test.each([
    ["a deadline", new ConnectError("slow", Code.DeadlineExceeded)],
    ["an internal error", new ConnectError("broken", Code.Internal)],
    ["a dropped connection", new TypeError("fetch failed")],
  ])("looks for the execution again when the lookup fails with %s", async (_label, failure) => {
    const { client } = createMockClient({
      startFailure: { error: new ConnectError("lost", Code.Unavailable), afterCreating: true },
      listFailuresAfterStart: [failure],
    });

    const result = await run(client);

    expect(result.success).toBe(true);
    expect(client.listWorkflowExecutions).toHaveBeenCalledTimes(4);
  });

  test("does not retry the lookup when the platform refuses it", async () => {
    const { client } = createMockClient({
      startFailure: { error: new ConnectError("lost", Code.Unavailable), afterCreating: true },
      listFailuresAfterStart: [new ConnectError("denied", Code.PermissionDenied)],
    });

    await expect(run(client)).rejects.toMatchObject({ code: "MIGRATION_OUTCOME_UNKNOWN" });

    expect(client.listWorkflowExecutions).toHaveBeenCalledTimes(3);
  });

  test("does not take an execution that existed before the start for the one it started", async () => {
    const error = new ConnectError("lost", Code.Unavailable);
    const { client } = createMockClient({
      startFailure: { error, afterCreating: false },
      priorExecutionIds: ["exec-old"],
    });

    await expect(run(client)).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      cause: error,
    });

    expect(client.getWorkflowExecution).not.toHaveBeenCalled();
  });

  test("does not attempt to delete a workflow that was never created", async () => {
    const { client } = createMockClient({ failOn: "createWorkflow" });

    await expect(run(client)).rejects.toThrow("createWorkflow failed");

    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.deleteWorkflowJobFunction).toHaveBeenCalledTimes(2);
  });

  test("reclaims an interrupted run's leftovers before recreating them", async () => {
    const { client, calls } = createMockClient({ leftoverWorkflowId: "stale-wf" });

    const result = await run(client);

    expect(result.success).toBe(true);
    // The stale workflow is deleted by id before the create path runs, so
    // `createFunctionRegistry` cannot fail on a name collision.
    expect(client.deleteWorkflow).toHaveBeenNthCalledWith(
      1,
      { workspaceId: "ws-1", workflowId: "stale-wf" },
      { signal: expect.any(AbortSignal) },
    );
    expect(calls.indexOf("deleteFunctionRegistry")).toBeLessThan(
      calls.indexOf("createFunctionRegistry"),
    );
  });

  test("labels every temporary resource immediately rather than via the deploy batch", async () => {
    const { client } = createMockClient();

    await run(client);

    const labeled = vi
      .mocked(writeMetadataLabelsDirect)
      .mock.calls.map(([, write]) => (write as { trn: string }).trn);
    const name = "tailordb-migration--tailordb--0003";
    expect(labeled).toEqual([
      `trn:v1:workspace:ws-1:function_registry:${name}`,
      `trn:v1:workspace:ws-1:workflow_job_function:${name}`,
      `trn:v1:workspace:ws-1:workflow:${name}`,
    ]);
  });
});

describe("observing when the migration script runs", () => {
  interface PollSpec {
    status: WorkflowExecution_Status;
    jobs: MessageInitShape<typeof WorkflowJobExecutionSchema>[];
  }

  function observedClient(polls: PollSpec[], logsByCall: Record<string, string[][]>) {
    const { client } = createMockClient();
    let poll = 0;
    client.getWorkflowExecution.mockImplementation(() => {
      const spec = polls[Math.min(poll, polls.length - 1)]!;
      poll++;
      return Promise.resolve({
        execution: { status: spec.status, jobExecutions: spec.jobs },
      });
    });
    const fetched = new Map<string, number>();
    client.getFunctionExecution.mockImplementation((request) => {
      const executionId = request.executionId ?? "";
      const sequence = logsByCall[executionId] ?? [[]];
      const index = fetched.get(executionId) ?? 0;
      fetched.set(executionId, index + 1);
      const messages = sequence[Math.min(index, sequence.length - 1)]!;
      return Promise.resolve({
        execution: { logEntries: messages.map((message) => ({ message })), result: "" },
      });
    });
    return { client };
  }

  function runObserved(client: OperatorClient, signal?: AbortSignal) {
    const events: string[] = [];
    const result = executeMigrationAsWorkflow({
      client,
      workspaceId: "ws-1",
      code: "// bundled",
      namespace: "tailordb",
      migrationNumber: 3,
      invoker,
      owner: { kind: "application", name: "my-app", id: "app-1" },
      maintenanceMode: true,
      pollIntervalMs: 0,
      commandContext: {},
      ...recordsNothing,
      onRunEvent: (event) => {
        if (event.type === "finished") events.push(`finished:${event.scriptStarted}`);
        else if (event.type !== "polled") events.push(event.type);
      },
      signal,
    });
    return { result, events };
  }

  const running = WorkflowJobExecution_Status.RUNNING;
  const succeeded = WorkflowJobExecution_Status.SUCCESS;

  async function upload(code: string) {
    const { client } = createMockClient();
    await executeMigrationAsWorkflow({
      client,
      workspaceId: "ws-1",
      code,
      namespace: "tailordb",
      migrationNumber: 3,
      invoker,
      owner: { kind: "application", name: "my-app", id: "app-1" },
      maintenanceMode: true,
      pollIntervalMs: 0,
      commandContext: {},
      ...recordsNothing,
    });
    const [stream] = client.createFunctionRegistry.mock.calls[0]!;
    let info: MessageInitShape<typeof CreateFunctionRegistryInfoSchema> | undefined;
    const chunks: Uint8Array[] = [];
    for await (const message of stream) {
      if (message.payload?.case === "info") info = message.payload.value;
      else if (message.payload?.case === "chunk") chunks.push(message.payload.value);
      else throw new Error(`unexpected upload payload: ${message.payload?.case}`);
    }
    return { content: Buffer.concat(chunks).toString("utf-8"), info };
  }

  function evaluate(content: string): string[] {
    const logged: string[] = [];
    vm.runInNewContext(content, { console: { log: (message: string) => logged.push(message) } });
    return logged;
  }

  test("uploads the script behind a log line that marks its start", async () => {
    const { content, info } = await upload("// bundled");

    expect(content.endsWith("\n// bundled")).toBe(true);
    expect(evaluate(content)).toEqual([MIGRATION_SCRIPT_STARTED_LOG]);
    expect(info).toMatchObject({
      sizeBytes: BigInt(Buffer.byteLength(content)),
      contentHash: crypto.createHash("sha256").update(content, "utf-8").digest("hex"),
    });
  });

  test("logs the start of a script that declares its own console", async () => {
    const { content } = await upload("const console = { log() {} };");

    expect(evaluate(content)).toEqual([MIGRATION_SCRIPT_STARTED_LOG]);
  });

  test("reports waiting until a running job logs the start, then running", async () => {
    const { client } = observedClient(
      [
        { status: WorkflowExecution_Status.PENDING, jobs: [] },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [[], [MIGRATION_SCRIPT_STARTED_LOG, "INFO backfilled 3 rows"]] },
    );

    const { result, events } = runObserved(client);

    expect(await result).toMatchObject({ success: true, logs: "INFO backfilled 3 rows" });
    expect(events).toEqual(["waiting", "running", "finished:true"]);
  });

  test("goes back to waiting while no job runs the script", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [
            { executionId: "fn-1", status: succeeded },
            { executionId: "fn-2", status: running },
          ],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [
            { executionId: "fn-1", status: succeeded },
            { executionId: "fn-2", status: running },
          ],
        },
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [
            { executionId: "fn-1", status: succeeded },
            { executionId: "fn-2", status: succeeded },
          ],
        },
      ],
      {
        "fn-1": [[MIGRATION_SCRIPT_STARTED_LOG]],
        "fn-2": [[], [MIGRATION_SCRIPT_STARTED_LOG]],
      },
    );

    const { result, events } = runObserved(client);

    await result;
    expect(events).toEqual(["waiting", "running", "waiting", "running", "finished:true"]);
  });

  test("reads a job's logs only until it is seen running the script", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [[MIGRATION_SCRIPT_STARTED_LOG]] },
    );

    await runObserved(client).result;

    // One read while polling, one for the final logs.
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);
  });

  test("notices a script that ran between two polls", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [[MIGRATION_SCRIPT_STARTED_LOG, "INFO done"]] },
    );

    const { result, events } = runObserved(client);

    expect(await result).toMatchObject({ success: true, logs: "INFO done" });
    expect(events).toEqual(["waiting", "finished:true"]);
  });

  test("rereads the logs of a finished run whose start has not arrived yet", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [["INFO done"], [MIGRATION_SCRIPT_STARTED_LOG, "INFO done"]] },
    );

    const { result, events } = runObserved(client);

    expect(await result).toMatchObject({ success: true, logs: "INFO done" });
    expect(events).toEqual(["waiting", "finished:true"]);
  });

  test("reports a finished run whose script was never seen starting", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [["INFO done"]] },
    );

    const { result, events } = runObserved(client);

    expect(await result).toMatchObject({ success: true, logs: "INFO done" });
    expect(events).toEqual(["waiting", "finished:false"]);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(3);
  });

  test("stops rereading the logs of a finished run when the signal aborts, and reports the run's outcome", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [["INFO done"]] },
    );
    const controller = new AbortController();
    const read = assertDefined(client.getFunctionExecution.getMockImplementation(), "read mock");
    client.getFunctionExecution.mockImplementation(async (...args) => {
      controller.abort(new Error("stop"));
      return await read(...args);
    });

    const { result, events } = runObserved(client, controller.signal);

    expect(await result).toMatchObject({ success: true, logs: "INFO done" });
    expect(events).toEqual(["waiting", "finished:false"]);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);
  });

  test("waits for a log read before the next poll, and stops one that does not answer when the signal aborts", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
      ],
      {},
    );
    const controller = new AbortController();
    const reason = new Error("stop");
    client.getFunctionExecution.mockImplementation((_request, options) => {
      const read = new Promise<never>((_resolve, reject) => {
        const signal = options?.signal;
        signal?.addEventListener("abort", () => reject(ConnectError.from(signal.reason)));
      });
      setTimeout(() => controller.abort(reason), 5);
      return read;
    });

    const { result, events } = runObserved(client, controller.signal);

    await expect(result).rejects.toMatchObject({
      code: "MIGRATION_OUTCOME_UNKNOWN",
      cause: reason,
    });
    expect(events).toEqual(["waiting"]);
    expect(client.getWorkflowExecution).toHaveBeenCalledTimes(1);
    expect(client.getFunctionExecution).toHaveBeenCalledWith(
      { workspaceId: "ws-1", executionId: "fn-1" },
      { signal: controller.signal },
    );
  });

  test("does not reread the logs of a failed run", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.FAILED,
          jobs: [{ executionId: "fn-1", status: WorkflowJobExecution_Status.FAILED }],
        },
      ],
      { "fn-1": [["ERROR boom"]] },
    );

    const { result, events } = runObserved(client);

    expect(await result).toMatchObject({ success: false });
    expect(events).toEqual(["waiting", "finished:false"]);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);
  });

  test("reports a poll that finds a running job without an execution as unknown", async () => {
    const { client } = observedClient(
      [
        { status: WorkflowExecution_Status.RUNNING, jobs: [{ executionId: "", status: running }] },
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [[MIGRATION_SCRIPT_STARTED_LOG, "INFO done"]] },
    );

    const { result, events } = runObserved(client);

    await result;
    expect(events).toEqual(["waiting", "unknown", "finished:true"]);
  });

  test("reports a poll whose job execution came back empty as unknown", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [[MIGRATION_SCRIPT_STARTED_LOG, "INFO done"]] },
    );
    client.getFunctionExecution.mockResolvedValueOnce(omitUndefined({ execution: undefined }));

    const { result, events } = runObserved(client);

    await result;
    expect(events).toEqual(["waiting", "unknown", "finished:true"]);
  });

  test("keeps polling when a job's logs cannot be read", async () => {
    const { client } = observedClient(
      [
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.RUNNING,
          jobs: [{ executionId: "fn-1", status: running }],
        },
        {
          status: WorkflowExecution_Status.SUCCESS,
          jobs: [{ executionId: "fn-1", status: succeeded }],
        },
      ],
      { "fn-1": [[MIGRATION_SCRIPT_STARTED_LOG]] },
    );
    client.getFunctionExecution
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable));

    const { result, events } = runObserved(client);

    expect(await result).toMatchObject({ success: true });
    expect(events).toEqual(["waiting", "unknown", "running", "finished:true"]);
  });
});

describe("readMigrationRunStatus", () => {
  test.each([
    { status: WorkflowExecution_Status.SUCCESS, expected: "succeeded" },
    { status: WorkflowExecution_Status.FAILED, expected: "failed" },
    { status: WorkflowExecution_Status.CANCELED, expected: "canceled" },
    { status: WorkflowExecution_Status.RUNNING, expected: "running" },
    { status: WorkflowExecution_Status.PENDING, expected: "running" },
  ])("reads $expected from the recorded execution", async ({ status, expected }) => {
    const { client } = createMockClient({ statuses: [status] });

    await expect(
      readMigrationRunStatus(client, "ws-1", "tailordb", {
        number: 3,
        executionId: "exec-1",
        kind: "main",
      }),
    ).resolves.toBe(expected);
    expect(client.getWorkflowExecution).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      executionId: "exec-1",
    });
  });

  test("reads the newest execution of the run when its execution was never recorded", async () => {
    const { client } = createMockClient({
      leftoverWorkflowId: "wf-1",
      leftoverExecutions: [{ id: "exec-1", status: WorkflowExecution_Status.SUCCESS }],
    });

    await expect(
      readMigrationRunStatus(client, "ws-1", "tailordb", { number: 3, kind: "main" }),
    ).resolves.toBe("succeeded");
  });

  test("reports a run whose workflow has no execution as not started", async () => {
    const { client } = createMockClient({ leftoverWorkflowId: "wf-1" });

    await expect(
      readMigrationRunStatus(client, "ws-1", "tailordb", { number: 3, kind: "main" }),
    ).resolves.toBe("not_started");
  });

  test("reports a run that never got as far as creating its workflow as not started", async () => {
    const { client } = createMockClient();

    await expect(
      readMigrationRunStatus(client, "ws-1", "tailordb", { number: 3, kind: "main" }),
    ).resolves.toBe("not_started");
  });

  test("reports a run whose executions cannot be listed as unknown", async () => {
    const { client } = createMockClient();
    client.listWorkflowExecutions.mockRejectedValueOnce(
      new ConnectError("unavailable", Code.Unavailable),
    );

    await expect(
      readMigrationRunStatus(client, "ws-1", "tailordb", { number: 3, kind: "main" }),
    ).resolves.toBe("unknown");
  });

  test.each([
    { status: "succeeded", resolution: "complete" },
    { status: "failed", resolution: "rollback" },
    { status: "canceled", resolution: "rollback" },
    { status: "not_started", resolution: "rollback" },
    { status: "running", resolution: undefined },
    { status: "unknown", resolution: undefined },
  ] as const)("settles a run that is $status with $resolution", ({ status, resolution }) => {
    expect(settlingResolution(status)).toBe(resolution);
  });

  test.each([
    ["is gone", new ConnectError("not found", Code.NotFound)],
    ["cannot be read", new ConnectError("unavailable", Code.Unavailable)],
  ])("reports a recorded execution that %s as unknown", async (_label, error) => {
    const { client } = createMockClient();
    client.getWorkflowExecution.mockRejectedValueOnce(error);

    await expect(
      readMigrationRunStatus(client, "ws-1", "tailordb", {
        number: 3,
        executionId: "exec-1",
        kind: "main",
      }),
    ).resolves.toBe("unknown");
  });
});
