import * as vm from "node:vm";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockOperatorClient, withSendGate } from "#/cli/test-helpers/operator-client";
import { matchesStatusFilter } from "#/cli/test-helpers/status-filter";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import { writeMetadataLabelsDirect } from "../label";
import {
  assertNoActiveMigrationExecution,
  assertSkippableSteps,
  executeMigrationStepsAsWorkflow,
  MIGRATION_SCRIPT_STARTED_LOG,
  migrationPlanFingerprint,
  readStepsOnNextDeploy,
  removeMigrationWorkflowResources,
  type MigrationRunEvent,
  type MigrationStepsWorkflowOptions,
  type SkippableStepsOptions,
} from "./migration-workflow";
import type { OperatorClient } from "#/cli/platform/client";
import type { InProgressMigration } from "#/cli/tailordb/migrate/types";
import type * as LoggerModule from "#/cli/ui/logger";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { AuthInvoker } from "@tailor-platform/tailor-proto/auth_resource_pb";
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
}));

vi.mock("../label", async (importOriginal) => ({
  ...(await importOriginal()),
  writeMetadataLabelsDirect: vi.fn(),
}));

const NAME = "tailordb-migration--tailordb--0003";
const RUNNER = `${NAME}--step`;
const ORDER = ["backfillUser", "backfillInvoice", "recomputeTotals"];
const invoker = { namespace: "auth", machineUserName: "migrator" } as AuthInvoker;

interface JobSpec {
  callIndex?: number;
  name?: string;
  status: WorkflowJobExecution_Status;
  logs?: string[];
  error?: string;
  result?: string;
}

interface ExecutionSpec {
  id: string;
  status: WorkflowExecution_Status;
  /** Statuses the first reads report before `status`. */
  earlierStatuses?: WorkflowExecution_Status[];
  jobs?: JobSpec[] | undefined;
}

interface StepsClientOptions {
  /** Temporary workflow left by an earlier run, with the plan it was created for. */
  existingWorkflow?: { id: string; plan?: string };
  /** Executions the platform lists for the temporary workflow name, newest first. */
  listed?: ExecutionSpec[];
  /** Status sequence and jobs of the execution this run starts or resumes. */
  run?: { statuses: WorkflowExecution_Status[]; jobs?: JobSpec[] };
  pollFailure?: Error;
  /** Makes starting the run fail, after the platform created its execution or before. */
  startFailure?: { error: Error; afterCreating: boolean };
}

function runnerJob(callIndex: number, status: WorkflowJobExecution_Status, logs: string[] = []) {
  return {
    callIndex,
    name: RUNNER,
    status,
    logs,
    result: JSON.stringify({ step: ORDER[callIndex] }),
  };
}

function createStepsClient(options: StepsClientOptions = {}) {
  const calls: string[] = [];
  const executions = new Map<string, ExecutionSpec>(
    (options.listed ?? []).map((execution) => [execution.id, execution]),
  );
  let polls = 0;
  let activeRunId: string | undefined;

  const toExecution = (
    spec: ExecutionSpec,
    status: WorkflowExecution_Status,
  ): MessageInitShape<typeof WorkflowExecutionSchema> => ({
    id: spec.id,
    status,
    jobExecutions: (spec.jobs ?? []).map(
      (job, index): MessageInitShape<typeof WorkflowJobExecutionSchema> => ({
        executionId: `${spec.id}-fn-${index}`,
        status: job.status,
        position:
          job.callIndex === undefined ? { depth: 0 } : { callIndex: job.callIndex, depth: 1 },
        kind: { case: "jobFunction", value: { name: job.name ?? NAME } },
      }),
    ),
  });

  const functionExecutions = new Map<string, JobSpec>();
  const remember = (spec: ExecutionSpec) =>
    (spec.jobs ?? []).forEach((job, index) =>
      functionExecutions.set(`${spec.id}-fn-${index}`, job),
    );
  for (const spec of executions.values()) remember(spec);

  const startRun = (id: string) => {
    activeRunId = id;
    const spec = { id, status: WorkflowExecution_Status.RUNNING, jobs: options.run?.jobs };
    executions.set(id, spec);
    remember(spec);
  };

  const client = mockOperatorClient({
    getWorkflowByName: async () => {
      calls.push("getWorkflowByName");
      if (!options.existingWorkflow) throw new ConnectError("not found", Code.NotFound);
      return { workflow: { id: options.existingWorkflow.id } };
    },
    getMetadata: async (request) => {
      calls.push(`getMetadata ${request.trn}`);
      const plan = options.existingWorkflow?.plan;
      const labels: Record<string, string> = plan ? { "sdk-migration-plan": plan } : {};
      return { metadata: { labels } };
    },
    listWorkflowExecutions: async (request) => {
      calls.push("listWorkflowExecutions");
      if (!options.existingWorkflow) throw new ConnectError("not found", Code.NotFound);
      return {
        executions: (options.listed ?? [])
          .map((spec) => toExecution(spec, spec.status))
          .filter((execution) => matchesStatusFilter(request.filter, execution.status ?? 0)),
        nextPageToken: "",
      };
    },
    createFunctionRegistry: async () => {
      calls.push("createFunctionRegistry");
      return {};
    },
    updateFunctionRegistry: async () => {
      calls.push("updateFunctionRegistry");
      return {};
    },
    createWorkflowJobFunction: async (request) => {
      calls.push(`createWorkflowJobFunction ${request.jobFunctionName}`);
      return { jobFunction: { version: request.jobFunctionName === RUNNER ? 2n : 1n } };
    },
    createWorkflow: async () => {
      calls.push("createWorkflow");
      return { workflow: { id: "wf-new" } };
    },
    startWorkflow: async () => {
      calls.push("startWorkflow");
      const failure = options.startFailure;
      if (failure && !failure.afterCreating) throw failure.error;
      startRun("exec-new");
      if (failure) throw failure.error;
      return { executionId: "exec-new" };
    },
    resumeWorkflowExecution: async (request) => {
      const executionId = request.executionId ?? "";
      calls.push(`resumeWorkflowExecution ${executionId}`);
      startRun(executionId);
      return { executionId };
    },
    getWorkflowExecution: async (request) => {
      const executionId = request.executionId ?? "";
      calls.push(`getWorkflowExecution ${executionId}`);
      const spec = executions.get(executionId);
      if (!spec) throw new ConnectError("not found", Code.NotFound);
      if (executionId !== activeRunId) {
        return { execution: toExecution(spec, spec.earlierStatuses?.shift() ?? spec.status) };
      }
      if (options.pollFailure) throw options.pollFailure;
      const statuses = options.run?.statuses ?? [WorkflowExecution_Status.SUCCESS];
      const status = statuses[Math.min(polls, statuses.length - 1)]!;
      polls++;
      return { execution: toExecution(spec, status) };
    },
    getFunctionExecution: async (request) => {
      const job = functionExecutions.get(request.executionId ?? "");
      return {
        execution: {
          logEntries: (job?.logs ?? []).map((message) => ({ message })),
          error: job?.error ? { message: job.error } : undefined,
          result: job?.result ?? "",
        },
      };
    },
    deleteWorkflow: async () => {
      calls.push("deleteWorkflow");
      return {};
    },
    deleteWorkflowJobFunction: async (request) => {
      calls.push(`deleteWorkflowJobFunction ${request.jobFunctionName}`);
      return {};
    },
    deleteFunctionRegistry: async () => {
      calls.push("deleteFunctionRegistry");
      return {};
    },
  });

  return { client, calls };
}

function run(
  client: OperatorClient,
  overrides: Partial<MigrationStepsWorkflowOptions> = {},
): ReturnType<typeof executeMigrationStepsAsWorkflow> {
  return executeMigrationStepsAsWorkflow({
    client,
    workspaceId: "ws-1",
    code: "// bundled steps",
    namespace: "tailordb",
    migrationNumber: 3,
    invoker,
    owner: { kind: "application", name: "my-app", id: "app-1" },
    maintenanceMode: true,
    pollIntervalMs: 0,
    order: ORDER,
    onBeforeStart: vi.fn(async () => {}),
    onExecutionStarted: vi.fn(async () => {}),
    notify: (level, message) => logger[level](message),
    ...overrides,
  });
}

function recordRunEvents() {
  const events: string[] = [];
  const onRunEvent = (event: MigrationRunEvent) => {
    if (event.type === "finished") events.push(`finished:${event.scriptStarted}`);
    else if (event.type !== "polled") events.push(event.type);
  };
  return { events, onRunEvent };
}

const ALL_STEPS_SUCCEEDED = [
  { status: WorkflowJobExecution_Status.SUCCESS },
  runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
  runnerJob(1, WorkflowJobExecution_Status.SUCCESS),
  runnerJob(2, WorkflowJobExecution_Status.SUCCESS),
];

describe("executeMigrationStepsAsWorkflow", () => {
  beforeEach(() => {
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.info).mockClear();
    vi.mocked(writeMetadataLabelsDirect).mockClear();
  });

  test("starts an orchestrator and a step runner, and keeps them after success", async () => {
    const onExecutionStarted = vi.fn(async () => {});
    const { client, calls } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });

    const result = await run(client, { onExecutionStarted });

    expect(result).toMatchObject({
      success: true,
      executionId: "exec-new",
      completedSteps: ORDER,
      failedSteps: [],
      stepsMayHaveCommitted: true,
    });
    expect(result.reusedEarlierRun).toBeUndefined();
    expect(client.createWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowName: NAME,
        mainJobFunctionName: NAME,
        jobFunctions: { [NAME]: 1n, [RUNNER]: 2n },
      }),
    );
    expect(client.createWorkflowJobFunction).toHaveBeenCalledWith(
      expect.objectContaining({ jobFunctionName: RUNNER, scriptRef: NAME }),
    );
    expect(onExecutionStarted).toHaveBeenCalledWith("exec-new");
    expect(calls.indexOf("startWorkflow")).toBeGreaterThan(calls.indexOf("createWorkflow"));
    expect(calls.filter((call) => call.startsWith("delete")).length).toBeLessThanOrEqual(4);
    expect(calls.slice(calls.indexOf("startWorkflow"))).not.toContain("deleteWorkflow");
  });

  test("labels the workflow with the plan it runs", async () => {
    const { client } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });

    await run(client);

    const workflowLabel = vi
      .mocked(writeMetadataLabelsDirect)
      .mock.calls.map(([, write]) => write)
      .find((write) => write.trn === `trn:v1:workspace:ws-1:workflow:${NAME}`);
    expect(workflowLabel?.labels?.["sdk-migration-plan"]).toBe(migrationPlanFingerprint(ORDER));
  });

  test("reports which steps committed when a later step fails, and keeps the run", async () => {
    const { client, calls } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.FAILED],
        jobs: [
          { status: WorkflowJobExecution_Status.FAILED },
          runnerJob(0, WorkflowJobExecution_Status.SUCCESS, ["backfilled 10 users"]),
          {
            ...runnerJob(1, WorkflowJobExecution_Status.FAILED),
            error: "column total does not exist",
          },
        ],
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({
      success: false,
      completedSteps: ["backfillUser"],
      failedSteps: ["backfillInvoice"],
      stepsMayHaveCommitted: true,
      error: "column total does not exist",
    });
    expect(result.logs).toContain("[backfillUser] backfilled 10 users");
    expect(calls.slice(calls.indexOf("startWorkflow"))).not.toContain("deleteWorkflow");
  });

  test("reports a canceled run as canceled, with the steps that committed before it", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.CANCELED],
        jobs: [
          { status: WorkflowJobExecution_Status.CANCELED },
          runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
          runnerJob(1, WorkflowJobExecution_Status.CANCELED),
        ],
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({
      success: false,
      canceled: true,
      completedSteps: ["backfillUser"],
      failedSteps: ["backfillInvoice"],
      error: "Migration workflow execution was canceled.",
    });
  });

  test("reports the failed step's error rather than another step's result", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.FAILED],
        jobs: [
          { status: WorkflowJobExecution_Status.FAILED },
          {
            ...runnerJob(1, WorkflowJobExecution_Status.FAILED),
            error: "column total does not exist",
          },
          {
            ...runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
            result: '{"step":"backfillUser"}',
          },
        ],
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({ success: false, error: "column total does not exist" });
  });

  test("tears the run down when it fails before any step started", async () => {
    const { client, calls } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.FAILED],
        jobs: [{ status: WorkflowJobExecution_Status.FAILED, error: "bad bundle" }],
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({
      success: false,
      stepsMayHaveCommitted: false,
      completedSteps: [],
    });
    expect(calls.slice(calls.indexOf("startWorkflow"))).toEqual(
      expect.arrayContaining([
        "deleteWorkflow",
        `deleteWorkflowJobFunction ${NAME}`,
        `deleteWorkflowJobFunction ${RUNNER}`,
        "deleteFunctionRegistry",
      ]),
    );
  });

  test.each([
    { name: "Unavailable", error: new ConnectError("lost", Code.Unavailable) },
    { name: "DeadlineExceeded", error: new ConnectError("lost", Code.DeadlineExceeded) },
    { name: "Internal", error: new ConnectError("lost", Code.Internal) },
    { name: "FailedPrecondition", error: new ConnectError("lost", Code.FailedPrecondition) },
    { name: "a dropped connection", error: new TypeError("fetch failed") },
  ])(
    "keeps the run when starting it fails with $name after the execution was created",
    async ({ error }) => {
      const onExecutionStarted = vi.fn(async () => {});
      const { client, calls } = createStepsClient({
        startFailure: { error, afterCreating: true },
      });

      await expect(run(client, { onExecutionStarted })).rejects.toMatchObject({
        code: "MIGRATION_START_UNCONFIRMED",
        message: expect.stringContaining("tailordb/0003"),
        cause: error,
      });
      expect(
        calls.slice(calls.indexOf("startWorkflow")).filter((call) => call.startsWith("delete")),
      ).toEqual([]);
      expect(onExecutionStarted).not.toHaveBeenCalled();
    },
  );

  test.each(
    [Code.InvalidArgument, Code.NotFound, Code.PermissionDenied, Code.Unauthenticated].map(
      (code) => ({ code, codeName: Code[code] }),
    ),
  )("tears the run down when the platform refuses to start it with $codeName", async ({ code }) => {
    const error = new ConnectError("refused", code);
    const { client, calls } = createStepsClient({
      startFailure: { error, afterCreating: false },
    });

    await expect(run(client)).rejects.toBe(error);
    expect(calls.slice(calls.indexOf("startWorkflow"))).toEqual(
      expect.arrayContaining([
        "deleteWorkflow",
        `deleteWorkflowJobFunction ${NAME}`,
        `deleteWorkflowJobFunction ${RUNNER}`,
        "deleteFunctionRegistry",
      ]),
    );
  });

  test("treats a run whose first step failed as nothing committed", async () => {
    const { client, calls } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.FAILED],
        jobs: [
          { status: WorkflowJobExecution_Status.FAILED },
          { ...runnerJob(0, WorkflowJobExecution_Status.FAILED), error: "first step broke" },
        ],
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({
      success: false,
      stepsMayHaveCommitted: false,
      completedSteps: [],
      failedSteps: ["backfillUser"],
      error: "first step broke",
    });
    expect(calls.slice(calls.indexOf("startWorkflow"))).toContain("deleteWorkflow");
  });

  test("treats a lost connection to the run as possibly committed", async () => {
    const { client, calls } = createStepsClient({ pollFailure: new Error("network down") });

    const result = await run(client);

    expect(result).toMatchObject({
      success: false,
      stepsMayHaveCommitted: true,
      executionId: "exec-new",
    });
    expect(result.error).toContain("network down");
    expect(calls.slice(calls.indexOf("startWorkflow"))).not.toContain("deleteWorkflow");
  });

  test("stops waiting for the run when the signal aborts, as a lost run whose steps may have committed", async () => {
    const { client, calls } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.RUNNING, WorkflowExecution_Status.SUCCESS],
        jobs: ALL_STEPS_SUCCEEDED,
      },
    });
    const controller = new AbortController();
    const reason = new Error("stop");
    const poll = assertDefined(client.getWorkflowExecution.getMockImplementation(), "poll mock");
    client.getWorkflowExecution.mockImplementation(async (...args) => {
      controller.abort(reason);
      return await poll(...args);
    });

    const result = await run(client, { signal: controller.signal });

    expect(result).toMatchObject({
      success: false,
      stepsMayHaveCommitted: true,
      runEnded: false,
      executionId: "exec-new",
    });
    expect(client.getWorkflowExecution).toHaveBeenCalledTimes(1);
    expect(calls.slice(calls.indexOf("startWorkflow"))).not.toContain("deleteWorkflow");
  });

  test("keeps the Platform's explanation when it loses track of the run", async () => {
    const { client } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.RUNNING], jobs: ALL_STEPS_SUCCEEDED },
    });
    client.getWorkflowExecution.mockRejectedValue(
      new ConnectError("workspace not found or can not be accessed", Code.NotFound),
    );

    await expect(run(client)).resolves.toMatchObject({
      stepsMayHaveCommitted: true,
      runEnded: false,
      error:
        "Lost track of migration workflow execution 'exec-new': Migration workflow execution 'exec-new' not found. [not_found] workspace not found or can not be accessed",
    });
  });

  test("starts no run when the signal aborts while it creates the workflow, removing what it created", async () => {
    const { client, calls } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });
    const controller = new AbortController();
    const reason = new Error("stop");
    const create = assertDefined(client.createWorkflow.getMockImplementation(), "create mock");
    client.createWorkflow.mockImplementation(async (...args) => {
      controller.abort(reason);
      return await create(...args);
    });

    await expect(run(client, { signal: controller.signal })).rejects.toBe(reason);
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(calls.slice(calls.indexOf("createWorkflow"))).toContain("deleteWorkflow");
  });

  test("starts no run when the signal aborts while the start waits to be sent, removing what it created", async () => {
    const { client, calls } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });
    const controller = new AbortController();
    const reason = new Error("stop");
    const sending = withSendGate(client, (method) => {
      if (method === "startWorkflow") controller.abort(reason);
    });

    await expect(run(sending, { signal: controller.signal })).rejects.toBe(reason);
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(calls.slice(calls.indexOf("createWorkflow"))).toContain("deleteWorkflow");
  });

  test("keeps waiting while the run reports no status yet", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.UNSPECIFIED, WorkflowExecution_Status.SUCCESS],
        jobs: ALL_STEPS_SUCCEEDED,
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({ success: true, completedSteps: ORDER });
  });

  test("keeps waiting while the run reports a status this SDK does not know", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [99 as WorkflowExecution_Status, WorkflowExecution_Status.SUCCESS],
        jobs: ALL_STEPS_SUCCEEDED,
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({ success: true, completedSteps: ORDER });
  });

  test("reports progress on every poll that finds the run active", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [
          WorkflowExecution_Status.RUNNING,
          WorkflowExecution_Status.RUNNING,
          WorkflowExecution_Status.SUCCESS,
        ],
        jobs: [
          { status: WorkflowJobExecution_Status.SUCCESS },
          runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
        ],
      },
    });
    client.getWorkflowExecution.mockRejectedValueOnce(
      new ConnectError("unavailable", Code.Unavailable),
    );
    const onStepsCompleted = vi.fn();

    await run(client, { onStepsCompleted });

    expect(onStepsCompleted.mock.calls).toEqual([
      [1, ORDER.length],
      [1, ORDER.length],
    ]);
  });

  test("counts only a running step, not the orchestrator, as running the script", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.RUNNING, WorkflowExecution_Status.SUCCESS],
        jobs: [
          { status: WorkflowJobExecution_Status.RUNNING, logs: [MIGRATION_SCRIPT_STARTED_LOG] },
        ],
      },
    });
    const { events, onRunEvent } = recordRunEvents();

    await run(client, { onRunEvent });

    expect(events).toEqual(["waiting", "finished:false"]);
  });

  test("reports a step job that logged its start as running the script", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.RUNNING, WorkflowExecution_Status.SUCCESS],
        jobs: [
          { status: WorkflowJobExecution_Status.SUSPEND, logs: [MIGRATION_SCRIPT_STARTED_LOG] },
          runnerJob(0, WorkflowJobExecution_Status.RUNNING, [
            MIGRATION_SCRIPT_STARTED_LOG,
            "backfilled 10 users",
          ]),
        ],
      },
    });
    const { events, onRunEvent } = recordRunEvents();

    const result = await run(client, { onRunEvent });

    expect(events).toEqual(["waiting", "running", "finished:true"]);
    expect(result.logs).toBe("[backfillUser] backfilled 10 users");
  });

  test("reports a poll of the run that failed as unknown", async () => {
    const { client } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.RUNNING, WorkflowExecution_Status.SUCCESS],
        jobs: [runnerJob(0, WorkflowJobExecution_Status.RUNNING, [MIGRATION_SCRIPT_STARTED_LOG])],
      },
    });
    client.getWorkflowExecution.mockRejectedValueOnce(
      new ConnectError("unavailable", Code.Unavailable),
    );
    const { events, onRunEvent } = recordRunEvents();

    await run(client, { onRunEvent });

    expect(events).toEqual(["waiting", "unknown", "running", "finished:true"]);
  });

  test("treats a run that disappears while polling as possibly committed", async () => {
    const { client } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });
    client.getWorkflowExecution.mockResolvedValueOnce(omitUndefined({ execution: undefined }));

    const result = await run(client);

    expect(result).toMatchObject({ success: false, stepsMayHaveCommitted: true });
    expect(result.error).toContain("Migration workflow execution 'exec-new' not found.");
  });

  test("treats a step that succeeded without a recorded position as possibly committed", async () => {
    const { client, calls } = createStepsClient({
      run: {
        statuses: [WorkflowExecution_Status.FAILED],
        jobs: [
          { status: WorkflowJobExecution_Status.FAILED },
          { name: RUNNER, status: WorkflowJobExecution_Status.SUCCESS },
          { ...runnerJob(1, WorkflowJobExecution_Status.FAILED), error: "boom" },
        ],
      },
    });

    const result = await run(client);

    expect(result).toMatchObject({ success: false, stepsMayHaveCommitted: true });
    expect(calls.slice(calls.indexOf("startWorkflow"))).not.toContain("deleteWorkflow");
  });

  test("refuses to reclaim leftovers while one of their executions is still active", async () => {
    const onBeforeStart = vi.fn(async () => {});
    const { client } = createStepsClient({
      existingWorkflow: { id: "wf-old" },
      listed: [{ id: "exec-old", status: WorkflowExecution_Status.RUNNING }],
    });

    await expect(run(client, { onBeforeStart })).rejects.toMatchObject({
      code: "MIGRATION_EXECUTION_ACTIVE",
      message: "Migration tailordb/0003 has an execution that is still running (exec-old).",
      suggestion:
        "Wait for it to finish, or check that no other deploy is running against this workspace, then deploy again.",
      context: { executionId: "exec-old" },
    });
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(onBeforeStart).not.toHaveBeenCalled();
  });

  test("fails with the listing's own error when the leftovers' executions cannot be listed", async () => {
    const onBeforeStart = vi.fn(async () => {});
    const { client } = createStepsClient({ existingWorkflow: { id: "wf-old" } });
    const lost = new ConnectError("lost", Code.Unavailable);
    client.listWorkflowExecutions.mockRejectedValueOnce(lost);

    await expect(run(client, { onBeforeStart })).rejects.toBe(lost);
    expect(client.deleteWorkflow).not.toHaveBeenCalled();
    expect(client.startWorkflow).not.toHaveBeenCalled();
    expect(onBeforeStart).not.toHaveBeenCalled();
  });

  test("calls onBeforeStart once no other execution is active and before starting a run", async () => {
    const { client, calls } = createStepsClient({
      run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });
    const onBeforeStart = vi.fn(async () => {
      calls.push("onBeforeStart");
    });

    await run(client, { onBeforeStart });

    expect(onBeforeStart).toHaveBeenCalledOnce();
    expect(calls.indexOf("onBeforeStart")).toBeGreaterThan(calls.indexOf("listWorkflowExecutions"));
    expect(calls.indexOf("onBeforeStart")).toBeLessThan(calls.indexOf("startWorkflow"));
  });

  describe("when the migration is already in progress", () => {
    const failedRun: ExecutionSpec = {
      id: "exec-old",
      status: WorkflowExecution_Status.FAILED,
      jobs: [
        { status: WorkflowJobExecution_Status.FAILED },
        runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
        runnerJob(1, WorkflowJobExecution_Status.FAILED),
      ],
    };

    test("resumes the failed run with the updated script when the plan is unchanged", async () => {
      const { client, calls } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      const result = await run(client, { inProgress: { executionId: "exec-old" } });

      expect(result).toMatchObject({ success: true, executionId: "exec-old" });
      expect(result.reusedEarlierRun).toBeUndefined();
      expect(calls).toContain("updateFunctionRegistry");
      expect(calls.indexOf("updateFunctionRegistry")).toBeLessThan(
        calls.indexOf("resumeWorkflowExecution exec-old"),
      );
      expect(client.createWorkflow).not.toHaveBeenCalled();
      expect(client.startWorkflow).not.toHaveBeenCalled();
      expect(client.deleteWorkflow).not.toHaveBeenCalled();
    });

    test("uploads the resumed script behind the log line that marks its start", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      await run(client, { inProgress: { executionId: "exec-old" } });

      const [stream] = client.updateFunctionRegistry.mock.calls[0]!;
      const chunks: Uint8Array[] = [];
      for await (const message of stream) {
        if (message.payload?.case === "chunk") chunks.push(message.payload.value);
      }
      const content = Buffer.concat(chunks).toString("utf-8");
      const logged: string[] = [];
      vm.runInNewContext(content, { console: { log: (message: string) => logged.push(message) } });
      expect(content.endsWith("\n// bundled steps")).toBe(true);
      expect(logged).toEqual([MIGRATION_SCRIPT_STARTED_LOG]);
    });

    test("resumes nothing when the signal aborts while it uploads the script", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });
      const controller = new AbortController();
      const reason = new Error("stop");
      const upload = assertDefined(
        client.updateFunctionRegistry.getMockImplementation(),
        "upload mock",
      );
      client.updateFunctionRegistry.mockImplementation(async (...args) => {
        controller.abort(reason);
        return await upload(...args);
      });

      await expect(
        run(client, { inProgress: { executionId: "exec-old" }, signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(client.resumeWorkflowExecution).not.toHaveBeenCalled();
    });

    test("resumes nothing when the signal aborts while the resume waits to be sent", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });
      const controller = new AbortController();
      const reason = new Error("stop");
      const sending = withSendGate(client, (method) => {
        if (method === "resumeWorkflowExecution") controller.abort(reason);
      });

      await expect(
        run(sending, { inProgress: { executionId: "exec-old" }, signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(client.resumeWorkflowExecution).not.toHaveBeenCalled();
    });

    test.each([
      { end: "failed", status: WorkflowExecution_Status.FAILED },
      { end: "was canceled", status: WorkflowExecution_Status.CANCELED },
    ])("takes the result of a run that $end when the deploy waited for it", async ({ status }) => {
      const { client, calls } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [{ ...failedRun, status }],
      });

      const result = await run(client, { inProgress: { executionId: "exec-old", awaited: true } });

      expect(result).toMatchObject({
        success: false,
        executionId: "exec-old",
        completedSteps: [ORDER[0]],
        runEnded: true,
      });
      expect(calls.filter((call) => !/^(get|list)/.test(call))).toEqual([]);
    });

    test("finds the run by name when its execution id was never recorded", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      await run(client, { inProgress: {} });

      expect(client.resumeWorkflowExecution).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        executionId: "exec-old",
      });
    });

    test("runs every step again when the planned steps changed", async () => {
      const { client, calls } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      const result = await run(client, { inProgress: { executionId: "exec-old" } });

      expect(result.success).toBe(true);
      expect(client.resumeWorkflowExecution).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("every step runs again"));
      expect(calls.indexOf("deleteWorkflow")).toBeLessThan(calls.indexOf("startWorkflow"));
    });

    test.each([
      { when: "before the deploy starts replacing it", abortsAt: "start", reachedRecord: 0 },
      { when: "while the deploy records the migration", abortsAt: "record", reachedRecord: 1 },
      {
        when: "while the deploy looks up the earlier run's workflow",
        abortsAt: "lookup",
        reachedRecord: 1,
      },
    ])(
      "keeps the earlier run when the signal aborts $when",
      async ({ abortsAt, reachedRecord }) => {
        const { client, calls } = createStepsClient({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [failedRun],
          run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
        });
        const controller = new AbortController();
        const reason = new Error("stop");
        if (abortsAt === "start") controller.abort(reason);
        const onBeforeStart = vi.fn(async () => {
          if (abortsAt === "record") controller.abort(reason);
          if (abortsAt === "lookup") {
            client.getWorkflowByName.mockImplementationOnce(async () => {
              controller.abort(reason);
              return { workflow: { id: "wf-old" } };
            });
          }
        });
        const onRemovingLeftovers = vi.fn();

        await expect(
          run(client, {
            inProgress: { executionId: "exec-old" },
            onBeforeStart,
            onRemovingLeftovers,
            signal: controller.signal,
          }),
        ).rejects.toBe(reason);
        expect(onBeforeStart).toHaveBeenCalledTimes(reachedRecord);
        expect(logger.warn).toHaveBeenCalledTimes(reachedRecord);
        expect(onRemovingLeftovers).not.toHaveBeenCalled();
        expect(calls).not.toContain("deleteWorkflow");
      },
    );

    test("reports removing the earlier run once its workflow is looked up, before deleting it", async () => {
      const { client, calls } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      await run(client, {
        inProgress: { executionId: "exec-old" },
        onRemovingLeftovers: () => calls.push("onRemovingLeftovers"),
      });

      const reported = calls.indexOf("onRemovingLeftovers");
      expect(calls.slice(reported - 1, reported + 2)).toEqual([
        "getWorkflowByName",
        "onRemovingLeftovers",
        "deleteWorkflow",
      ]);
    });

    test("does not report removing the earlier run when looking up its workflow fails", async () => {
      const { client, calls } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
        listed: [failedRun],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });
      const lookupError = new ConnectError("down", Code.Unavailable);
      const onRemovingLeftovers = vi.fn();

      await expect(
        run(client, {
          inProgress: { executionId: "exec-old" },
          onBeforeStart: async () => {
            client.getWorkflowByName.mockRejectedValueOnce(lookupError);
          },
          onRemovingLeftovers,
        }),
      ).rejects.toBe(lookupError);
      expect(onRemovingLeftovers).not.toHaveBeenCalled();
      expect(calls).not.toContain("deleteWorkflow");
    });

    test("runs every step again when the earlier run is gone", async () => {
      const { client } = createStepsClient({
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      const result = await run(client, { inProgress: { executionId: "exec-gone" } });

      expect(result.success).toBe(true);
      expect(client.startWorkflow).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("every step runs again"));
    });

    test("reports through notify and calls onBeforeStart before running every step again", async () => {
      const { client, calls } = createStepsClient({
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });
      const notify = vi.fn();
      const onBeforeStart = vi.fn(async () => {
        calls.push("onBeforeStart");
      });

      await run(client, { inProgress: { executionId: "exec-gone" }, notify, onBeforeStart });

      expect(notify).toHaveBeenCalledWith(
        "warn",
        expect.stringContaining("every step runs again"),
        expect.any(String),
      );
      expect(logger.warn).not.toHaveBeenCalled();
      expect(onBeforeStart).toHaveBeenCalledOnce();
      expect(calls.indexOf("onBeforeStart")).toBeLessThan(calls.indexOf("startWorkflow"));
    });

    test("does not run the steps again when the earlier run already succeeded", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [
          { id: "exec-old", status: WorkflowExecution_Status.SUCCESS, jobs: ALL_STEPS_SUCCEEDED },
        ],
      });

      const result = await run(client, { inProgress: { executionId: "exec-old" } });

      expect(result).toMatchObject({
        success: true,
        completedSteps: ORDER,
        reusedEarlierRun: true,
      });
      expect(client.startWorkflow).not.toHaveBeenCalled();
      expect(client.resumeWorkflowExecution).not.toHaveBeenCalled();
    });

    test("runs every step again when the steps changed after the earlier run succeeded", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
        listed: [
          { id: "exec-old", status: WorkflowExecution_Status.SUCCESS, jobs: ALL_STEPS_SUCCEEDED },
        ],
        run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
      });

      const result = await run(client, { inProgress: { executionId: "exec-old" } });

      expect(result).toMatchObject({ success: true, executionId: "exec-new" });
      expect(client.startWorkflow).toHaveBeenCalledOnce();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("every step runs again"));
    });

    test("waits for an earlier run that is still active instead of starting another", async () => {
      const { client } = createStepsClient({
        existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
        listed: [{ id: "exec-old", status: WorkflowExecution_Status.RUNNING }],
      });
      client.getWorkflowExecution.mockImplementationOnce(async () => ({
        execution: { id: "exec-old", status: WorkflowExecution_Status.RUNNING, jobExecutions: [] },
      }));
      client.getWorkflowExecution.mockImplementationOnce(async () => ({
        execution: { id: "exec-old", status: WorkflowExecution_Status.RUNNING, jobExecutions: [] },
      }));
      client.getWorkflowExecution.mockImplementationOnce(async () => ({
        execution: {
          id: "exec-old",
          status: WorkflowExecution_Status.SUCCESS,
          jobExecutions: [],
        },
      }));

      const result = await run(client, { inProgress: { executionId: "exec-old" } });

      expect(result.success).toBe(true);
      expect(result.reusedEarlierRun).toBeUndefined();
      expect(client.startWorkflow).not.toHaveBeenCalled();
      expect(client.resumeWorkflowExecution).not.toHaveBeenCalled();
    });

    test.each([
      ["succeeds", WorkflowExecution_Status.SUCCESS],
      ["fails", WorkflowExecution_Status.FAILED],
    ])(
      "runs every step again when the steps changed and an earlier active run %s",
      async (_label, finalStatus) => {
        const { client } = createStepsClient({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [{ id: "exec-old", status: finalStatus }],
          run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
        });
        client.getWorkflowExecution.mockImplementationOnce(async () => ({
          execution: {
            id: "exec-old",
            status: WorkflowExecution_Status.RUNNING,
            jobExecutions: [],
          },
        }));
        client.getWorkflowExecution.mockImplementationOnce(async () => ({
          execution: { id: "exec-old", status: finalStatus, jobExecutions: [] },
        }));

        const result = await run(client, { inProgress: { executionId: "exec-old" } });

        expect(result).toMatchObject({ success: true, executionId: "exec-new" });
        expect(client.startWorkflow).toHaveBeenCalledOnce();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("every step runs again"));
      },
    );

    test.each([
      {
        stop: "the signal aborts",
        poll: (controller: AbortController) => async () => {
          controller.abort(new Error("stop"));
          return {
            execution: {
              id: "exec-old",
              status: WorkflowExecution_Status.RUNNING,
              jobExecutions: [],
            },
          };
        },
      },
      {
        stop: "polling it fails",
        poll: () => async () => {
          throw new ConnectError("lost", Code.Internal);
        },
      },
    ])(
      "starts no other run when $stop while it waits for an earlier active run whose steps changed",
      async ({ poll }) => {
        const { client, calls } = createStepsClient({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [{ id: "exec-old", status: WorkflowExecution_Status.SUCCESS }],
          run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
        });
        const controller = new AbortController();
        client.getWorkflowExecution.mockImplementationOnce(async () => ({
          execution: {
            id: "exec-old",
            status: WorkflowExecution_Status.RUNNING,
            jobExecutions: [],
          },
        }));
        client.getWorkflowExecution.mockImplementationOnce(poll(controller));

        const result = await run(client, {
          inProgress: { executionId: "exec-old" },
          signal: controller.signal,
        });

        expect(result).toMatchObject({
          success: false,
          runEnded: false,
          stepsMayHaveCommitted: true,
          executionId: "exec-old",
        });
        expect(client.startWorkflow).not.toHaveBeenCalled();
        expect(calls).not.toContain("deleteWorkflow");
      },
    );

    describe("when every step has to run again", () => {
      const succeededThenFailed = (status: WorkflowExecution_Status): ExecutionSpec => ({
        id: "exec-old",
        status,
        jobs: [
          { status: WorkflowJobExecution_Status.FAILED },
          runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
          runnerJob(1, WorkflowJobExecution_Status.SUCCESS),
          runnerJob(2, WorkflowJobExecution_Status.FAILED),
        ],
      });
      const runKeeping = (
        clientOptions: Parameters<typeof createStepsClient>[0],
        overrides: Partial<MigrationStepsWorkflowOptions> = {},
      ) => {
        const notify = vi.fn();
        const created = createStepsClient({
          run: { statuses: [WorkflowExecution_Status.SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
          ...clientOptions,
        });
        return {
          notify,
          ...created,
          result: () =>
            run(created.client, {
              inProgress: { executionId: "exec-old" },
              notify,
              ...overrides,
            }),
        };
      };

      test("names the steps that already succeeded when the planned steps changed", async () => {
        const { notify, result } = runKeeping({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
        });

        await result();

        expect(notify).toHaveBeenCalledWith(
          "warn",
          expect.stringMatching(/steps changed.*backfillUser, backfillInvoice/),
          expect.stringContaining(
            "pass tailordb/backfillUser,tailordb/backfillInvoice as `migrationSkipSteps` / `--migration-skip-steps`.",
          ),
        );
      });

      test("explains that the earlier run was canceled and still lists the succeeded steps", async () => {
        const { notify, result } = runKeeping({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
          listed: [succeededThenFailed(WorkflowExecution_Status.CANCELED)],
        });

        await result();

        expect(notify).toHaveBeenCalledWith(
          "warn",
          expect.stringMatching(/canceled.*backfillUser, backfillInvoice/),
          expect.stringContaining(
            "To skip succeeded steps when a deploy runs every step of a migration in progress again, pass tailordb/backfillUser,tailordb/backfillInvoice as `migrationSkipSteps` / `--migration-skip-steps`. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.",
          ),
        );
      });

      test("builds the suggested option only from steps that still exist, while listing every succeeded step", async () => {
        const { notify, result } = runKeeping(
          {
            existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
            listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
          },
          { order: ["backfillUser", "renamedTotals"] },
        );

        await result();

        const [, message, suggestion] = notify.mock.calls[0]!;
        expect(message).toContain(
          "every step runs again, including backfillUser, which already succeeded. Already succeeded, but no longer steps of this migration: backfillInvoice. A renamed step runs again and cannot be skipped unless you give it its earlier name back.",
        );
        expect(suggestion).toContain(
          "pass tailordb/backfillUser as `migrationSkipSteps` / `--migration-skip-steps`.",
        );
        expect(suggestion).not.toContain("backfillInvoice");
      });

      test("does not offer skipping when none of the succeeded steps still exist", async () => {
        const { notify, result } = runKeeping(
          {
            existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(ORDER) },
            listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
          },
          { order: ["renamedUser", "renamedTotals"] },
        );

        await result();

        const [, message, suggestion] = notify.mock.calls[0]!;
        expect(message).toContain("backfillUser, backfillInvoice");
        expect(suggestion).not.toContain("--migration-skip-steps");
        expect(suggestion).toContain("safe to run twice");
      });

      test("does not offer skipping when the earlier run can no longer be read", async () => {
        const { notify, result } = runKeeping({});

        await result();

        const [, message, suggestion] = notify.mock.calls[0]!;
        expect(message).toContain("no longer available");
        expect(suggestion).not.toContain("--migration-skip-steps");
        expect(suggestion).toContain("safe to run twice");
      });

      test("does not list or offer skipping when no step had succeeded", async () => {
        const { notify, result } = runKeeping({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [
            {
              id: "exec-old",
              status: WorkflowExecution_Status.FAILED,
              jobs: [{ status: WorkflowJobExecution_Status.FAILED }],
            },
          ],
        });

        await result();

        const [, message, suggestion] = notify.mock.calls[0]!;
        expect(message).not.toContain("already succeeded");
        expect(suggestion).not.toContain("--migration-skip-steps");
      });

      test("does not tell the user to interrupt a deploy whose run starts without waiting", async () => {
        const { notify, result } = runKeeping({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
        });

        await result();

        const [, , suggestion] = notify.mock.calls[0]!;
        expect(suggestion).not.toContain("interrupt");
        expect(suggestion).toContain("starts the run without waiting");
      });

      test("says when the results of some succeeded steps could not be read, so the list may be incomplete", async () => {
        const { notify, client, result } = runKeeping({
          existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
          listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
        });
        client.getFunctionExecution.mockRejectedValue(new ConnectError("lost", Code.Internal));

        await result();

        const [, message] = notify.mock.calls[0]!;
        expect(message).toContain("could not be read");
      });

      test("names the succeeded steps that still run again when only some of them are skipped", async () => {
        const { notify, result } = runKeeping(
          {
            existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
            listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
          },
          { skipSteps: ["backfillUser"] },
        );

        await result();

        const [, message, suggestion] = notify.mock.calls[0]!;
        expect(message).toContain("skipping backfillUser");
        expect(message).toContain("backfillInvoice already succeeded but runs again");
        expect(suggestion).toContain(
          "To skip backfillInvoice as well when a deploy runs every step again, pass tailordb/backfillUser,tailordb/backfillInvoice as `migrationSkipSteps` / `--migration-skip-steps`. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.",
        );
      });

      test.each([
        {
          reason: "even though the plan changed",
          plan: ["backfillUser"],
          status: WorkflowExecution_Status.FAILED,
        },
        {
          reason: "after the earlier run was canceled",
          plan: ORDER,
          status: WorkflowExecution_Status.CANCELED,
        },
      ])("starts a new run that skips the requested steps $reason", async ({ plan, status }) => {
        const { client, result } = runKeeping(
          {
            existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(plan) },
            listed: [succeededThenFailed(status)],
          },
          { skipSteps: ["backfillUser"] },
        );

        await expect(result()).resolves.toMatchObject({ success: true, executionId: "exec-new" });
        expect(client.resumeWorkflowExecution).not.toHaveBeenCalled();
        expect(client.startWorkflow).toHaveBeenCalledOnce();
      });

      test("reports the skipped steps instead of claiming that every step runs again", async () => {
        const { notify, result } = runKeeping(
          {
            existingWorkflow: { id: "wf-old", plan: migrationPlanFingerprint(["backfillUser"]) },
            listed: [succeededThenFailed(WorkflowExecution_Status.FAILED)],
          },
          { skipSteps: ["backfillUser", "backfillInvoice"] },
        );

        await result();

        const [level, message, suggestion] = notify.mock.calls[0]!;
        expect(level).toBe("warn");
        expect(message).not.toContain("every step runs again");
        expect(message).toContain("skipping backfillUser, backfillInvoice.");
        expect(suggestion).toBe(
          "Every other step runs again, so each must be safe to run twice. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.",
        );
      });
    });
  });
});

describe("assertSkippableSteps", () => {
  const succeededRun: ExecutionSpec = {
    id: "exec-old",
    status: WorkflowExecution_Status.FAILED,
    jobs: [
      { status: WorkflowJobExecution_Status.FAILED },
      runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
      runnerJob(1, WorkflowJobExecution_Status.FAILED),
    ],
  };
  const check = (requested: string[], clientOptions: Parameters<typeof createStepsClient>[0]) =>
    assertSkippableSteps({
      client: createStepsClient(clientOptions).client,
      workspaceId: "ws-1",
      namespace: "tailordb",
      migrationNumber: 3,
      order: ORDER,
      inProgress: { executionId: "exec-old" },
      requested,
      commandContext: { contextArgs: ["--workspace-id=ws-1"] },
    });

  test("accepts steps that succeeded in the earlier run", async () => {
    await expect(
      check(["backfillUser"], { existingWorkflow: { id: "wf-old" }, listed: [succeededRun] }),
    ).resolves.toBeUndefined();
  });

  test("rejects a step that did not succeed, naming the ones that did", async () => {
    await expect(
      check(["backfillInvoice"], { existingWorkflow: { id: "wf-old" }, listed: [succeededRun] }),
    ).rejects.toMatchObject({
      code: "MIGRATION_SKIP_STEPS_INVALID",
      context: {
        namespace: "tailordb",
        migrationNumber: 3,
        requested: ["backfillInvoice"],
        invalid: [{ step: "backfillInvoice", reason: "not_succeeded" }],
        succeededSteps: ["backfillUser"],
      },
    });
  });

  test("suggests only succeeded steps that the migration still defines", async () => {
    const error = await assertSkippableSteps({
      client: createStepsClient({
        existingWorkflow: { id: "wf-old" },
        listed: [succeededRun],
      }).client,
      workspaceId: "ws-1",
      namespace: "tailordb",
      migrationNumber: 3,
      order: ["renamedUser", "backfillInvoice", "recomputeTotals"],
      inProgress: { executionId: "exec-old" },
      requested: ["backfillInvoice"],
      commandContext: {},
    }).catch((thrown: Error) => thrown);

    expect(error).toMatchObject({
      code: "MIGRATION_SKIP_STEPS_INVALID",
      suggestion: expect.stringMatching(
        /^None of the steps that succeeded in the earlier run is still a step.* Remove this migration's entries from `migrationSkipSteps` \/ `--migration-skip-steps`\.$/,
      ),
      context: { succeededSteps: ["backfillUser"] },
    });
  });

  test("does not call a step unsuccessful when the earlier run's step results could not be read", async () => {
    const { client } = createStepsClient({
      existingWorkflow: { id: "wf-old" },
      listed: [succeededRun],
    });
    client.getFunctionExecution.mockRejectedValue(new ConnectError("lost", Code.Internal));

    const error = await assertSkippableSteps({
      client,
      workspaceId: "ws-1",
      namespace: "tailordb",
      migrationNumber: 3,
      order: ORDER,
      inProgress: { executionId: "exec-old" },
      requested: ["backfillUser"],
      commandContext: {},
    }).catch((thrown: Error) => thrown);

    expect(error).toMatchObject({
      code: "MIGRATION_SKIP_STEPS_UNVERIFIED",
      context: { invalid: [{ step: "backfillUser", reason: "unverified" }] },
    });
    expect((error as { suggestion?: string }).suggestion).not.toContain("Remove");
  });

  test("rejects a step that the migration does not define", async () => {
    await expect(
      check(["renamedAway"], { existingWorkflow: { id: "wf-old" }, listed: [succeededRun] }),
    ).rejects.toMatchObject({
      code: "MIGRATION_SKIP_STEPS_INVALID",
      context: { invalid: [{ step: "renamedAway", reason: "unknown_step" }] },
    });
  });

  test("rejects every request when the earlier run is no longer available, saying how to keep steps from running again", async () => {
    await expect(check(["backfillUser"], {})).rejects.toMatchObject({
      code: "MIGRATION_SKIP_STEPS_INVALID",
      message:
        "Cannot skip steps of migration tailordb/0003: 'backfillUser' cannot be checked because the migration's earlier run is no longer available.",
      suggestion:
        "Remove this migration's entries from `migrationSkipSteps` / `--migration-skip-steps`: the next deploy runs every step again. " +
        "To keep a step that is not safe to run twice from running again, apply what the steps that have not completed do yourself (for example with `tailor query --engine sql`), " +
        "then run `tailor tailordb migration resolve --complete --namespace tailordb --workspace-id=ws-1` instead of deploying.",
      context: { invalid: [{ step: "backfillUser", reason: "no_earlier_run" }] },
    });
  });

  test("rejects a step when no step succeeded in the earlier run", async () => {
    const noneSucceeded: ExecutionSpec = {
      id: "exec-old",
      status: WorkflowExecution_Status.CANCELED,
      jobs: [runnerJob(0, WorkflowJobExecution_Status.CANCELED)],
    };
    await expect(
      check(["backfillUser"], { existingWorkflow: { id: "wf-old" }, listed: [noneSucceeded] }),
    ).rejects.toMatchObject({
      code: "MIGRATION_SKIP_STEPS_INVALID",
      suggestion:
        "Skipping applies only to a migration that an earlier deploy left partially applied, and only to its steps that succeeded. Remove this migration's entries from `migrationSkipSteps` / `--migration-skip-steps`.",
    });
  });
});

describe("readStepsOnNextDeploy", () => {
  const MIGRATION = { namespace: "tailordb", migrationNumber: 3 };
  const announce = (client: OperatorClient, overrides: Partial<SkippableStepsOptions> = {}) =>
    readStepsOnNextDeploy({
      ...MIGRATION,
      client,
      workspaceId: "ws-1",
      order: ORDER,
      inProgress: { executionId: "exec-old" },
      requested: [],
      commandContext: { contextArgs: ["--workspace-id=ws-1"] },
      ...overrides,
    });
  const earlierRun = (
    status: WorkflowExecution_Status,
    jobs: JobSpec[] = [
      { status: WorkflowJobExecution_Status.FAILED, error: "step failed" },
      runnerJob(0, WorkflowJobExecution_Status.SUCCESS, ["2 rows with an error flag"]),
      runnerJob(1, WorkflowJobExecution_Status.SUCCESS),
      {
        callIndex: 2,
        name: RUNNER,
        status: WorkflowJobExecution_Status.FAILED,
        error: "Error: column total does not exist",
      },
    ],
  ): ExecutionSpec => ({ id: "exec-old", status, jobs });
  const { FAILED, SUCCESS, CANCELED, RUNNING } = WorkflowExecution_Status;
  const madeFor = (order: readonly string[]) => ({
    id: "wf-old",
    plan: migrationPlanFingerprint(order),
  });
  const SKIP_BOTH = "tailordb/backfillUser,tailordb/backfillInvoice";
  const KEEP_BOTH = `To keep backfillUser, backfillInvoice from running again, pass ${SKIP_BOTH} as \`migrationSkipSteps\` / \`--migration-skip-steps\` when you deploy. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.`;

  test.each<{
    earlier: string;
    client: StepsClientOptions;
    order?: string[];
    announced: Omit<InProgressMigration, "namespace" | "migrationNumber">;
    deployed: "resumes" | "starts" | "neither";
  }>([
    {
      earlier: "failed at a step",
      client: { existingWorkflow: madeFor(ORDER), listed: [earlierRun(FAILED)] },
      announced: {
        nextDeploy: "resume",
        completedSteps: ["backfillUser", "backfillInvoice"],
        resumesAt: "recomputeTotals",
        error: "Error: column total does not exist",
        message:
          "Migration tailordb/0003 is in progress and resumes at recomputeTotals. Completed, not run again: backfillUser, backfillInvoice. recomputeTotals failed in the earlier run: Error: column total does not exist",
      },
      deployed: "resumes",
    },
    {
      earlier: "failed after its last step",
      client: {
        existingWorkflow: madeFor(ORDER),
        listed: [earlierRun(FAILED, ALL_STEPS_SUCCEEDED)],
      },
      announced: {
        nextDeploy: "resume",
        completedSteps: ORDER,
        message:
          "Migration tailordb/0003 is in progress, and every step completed in the earlier run. A deploy finishes the migration without running one again.",
      },
      deployed: "resumes",
    },
    {
      earlier: "succeeded",
      client: {
        existingWorkflow: madeFor(ORDER),
        listed: [earlierRun(SUCCESS, ALL_STEPS_SUCCEEDED)],
      },
      announced: {
        nextDeploy: "resume",
        completedSteps: ORDER,
        message:
          "Migration tailordb/0003 is in progress, and every step completed in the earlier run. A deploy finishes the migration without running one again.",
      },
      deployed: "neither",
    },
    {
      earlier: "was canceled",
      client: { existingWorkflow: madeFor(ORDER), listed: [earlierRun(CANCELED)] },
      announced: {
        nextDeploy: "rerun",
        completedSteps: ["backfillUser", "backfillInvoice"],
        rerunSteps: ["backfillUser", "backfillInvoice"],
        migrationSkipSteps: ["backfillUser", "backfillInvoice"],
        message:
          "Migration tailordb/0003 cannot be resumed because its earlier run was canceled; every step runs again, including backfillUser, backfillInvoice, which already succeeded.",
        suggestion: KEEP_BOTH,
      },
      deployed: "starts",
    },
    {
      earlier: "was canceled before a step completed",
      client: { existingWorkflow: madeFor(ORDER), listed: [earlierRun(CANCELED, [])] },
      announced: {
        nextDeploy: "rerun",
        completedSteps: [],
        rerunSteps: [],
        message:
          "Migration tailordb/0003 cannot be resumed because its earlier run was canceled; every step runs again.",
        suggestion:
          "A step that had already committed would run a second time, so each step must be safe to run twice.",
      },
      deployed: "starts",
    },
    {
      earlier: "failed before a step was added",
      client: { existingWorkflow: madeFor(ORDER), listed: [earlierRun(FAILED)] },
      order: ["backfillUser", "backfillInvoice", "audit", "recomputeTotals"],
      announced: {
        nextDeploy: "rerun",
        completedSteps: ["backfillUser", "backfillInvoice"],
        rerunSteps: ["backfillUser", "backfillInvoice"],
        migrationSkipSteps: ["backfillUser", "backfillInvoice"],
        message:
          "Migration tailordb/0003 cannot be resumed because its steps changed since its earlier run; every step runs again, including backfillUser, backfillInvoice, which already succeeded.",
        suggestion: KEEP_BOTH,
      },
      deployed: "starts",
    },
    {
      earlier: "failed before a completed step was renamed",
      client: { existingWorkflow: madeFor(ORDER), listed: [earlierRun(FAILED)] },
      order: ["backfillUsers", "backfillInvoice", "recomputeTotals"],
      announced: {
        nextDeploy: "rerun",
        completedSteps: ["backfillUser", "backfillInvoice"],
        rerunSteps: ["backfillInvoice"],
        migrationSkipSteps: ["backfillInvoice"],
        message:
          "Migration tailordb/0003 cannot be resumed because its steps changed since its earlier run; every step runs again, including backfillInvoice, which already succeeded. Already succeeded, but no longer steps of this migration: backfillUser. A renamed step runs again and cannot be skipped unless you give it its earlier name back.",
        suggestion:
          "To keep backfillInvoice from running again, pass tailordb/backfillInvoice as `migrationSkipSteps` / `--migration-skip-steps` when you deploy. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.",
      },
      deployed: "starts",
    },
    {
      earlier: "is gone",
      client: { existingWorkflow: madeFor(ORDER) },
      announced: {
        nextDeploy: "rerun",
        message:
          "Migration tailordb/0003 cannot be resumed because its earlier run is no longer available; every step runs again.",
        suggestion: `To keep a step that is not safe to run twice from running again, apply what the steps that have not completed do yourself (for example with \`tailor query --engine sql\`), then run \`tailor tailordb migration resolve --complete --namespace tailordb --workspace-id=ws-1\` instead of deploying.`,
      },
      deployed: "starts",
    },
    {
      earlier: "is still running",
      client: {
        existingWorkflow: madeFor(ORDER),
        listed: [{ ...earlierRun(FAILED), earlierStatuses: [RUNNING, RUNNING] }],
      },
      announced: {
        nextDeploy: "wait",
        message:
          'Migration tailordb/0003 is still running from an earlier deploy, and a deploy waits for that run first. The deploy finishes the migration if that run succeeds, and stops if it fails or is canceled, after rolling the migration back when migrate.ts exports `onFailure = "rollback"`.',
      },
      deployed: "neither",
    },
    {
      earlier: "is still running with other steps",
      client: {
        existingWorkflow: madeFor(["backfillUser"]),
        listed: [{ ...earlierRun(FAILED), earlierStatuses: [RUNNING, RUNNING] }],
      },
      announced: {
        nextDeploy: "rerun",
        completedSteps: ["backfillUser", "backfillInvoice"],
        message:
          "Migration tailordb/0003 is still running from an earlier deploy, and a deploy waits for that run first. Migration tailordb/0003 cannot be resumed because its steps changed since its earlier run; every step runs again, including backfillUser, backfillInvoice, which already succeeded.",
        suggestion:
          "Steps can still complete in that run, and one missing from this list would run twice. Before you deploy, wait until the run has ended, then run `tailor tailordb migration status --namespace tailordb --workspace-id=ws-1`, which names every completed step and how to skip it.",
      },
      deployed: "starts",
    },
  ])(
    "announces what the deploy does when the earlier run $earlier, with reads only",
    async ({ client: clientOptions, order = ORDER, announced, deployed }) => {
      const { client, calls } = createStepsClient({
        run: { statuses: [SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
        ...clientOptions,
      });

      await expect(announce(client, { order })).resolves.toEqual({ ...MIGRATION, ...announced });
      expect(calls.filter((call) => !/^(get|list)/.test(call))).toEqual([]);

      await run(client, { order, inProgress: { executionId: "exec-old" } });

      const did = calls.includes("resumeWorkflowExecution exec-old")
        ? "resumes"
        : calls.includes("startWorkflow")
          ? "starts"
          : "neither";
      expect(did).toBe(deployed);
    },
  );

  test("announces the rollback of a run that failed while the deploy waited for it", async () => {
    const { client } = createStepsClient({
      existingWorkflow: madeFor(ORDER),
      listed: [earlierRun(FAILED)],
    });

    await expect(
      announce(client, { inProgress: { executionId: "exec-old", awaited: true } }),
    ).resolves.toEqual({
      ...MIGRATION,
      nextDeploy: "wait",
      message:
        "The run of migration tailordb/0003 that an earlier deploy started did not succeed, so the deploy rolls the migration back and stops.",
    });
  });

  test("counts only requested skips the deploy accepts, and offers the rest in one value", async () => {
    const { client } = createStepsClient({
      existingWorkflow: madeFor(["backfillUser"]),
      listed: [earlierRun(FAILED)],
    });

    await expect(
      announce(client, { requested: ["backfillUser", "recomputeTotals"] }),
    ).resolves.toEqual({
      ...MIGRATION,
      nextDeploy: "rerun",
      completedSteps: ["backfillUser", "backfillInvoice"],
      rerunSteps: ["backfillInvoice"],
      migrationSkipSteps: ["backfillUser", "backfillInvoice"],
      message:
        "Migration tailordb/0003 cannot be resumed because its steps changed since its earlier run; its steps run again, skipping backfillUser. backfillInvoice already succeeded but runs again.",
      suggestion: `To keep backfillInvoice from running again, pass ${SKIP_BOTH} as \`migrationSkipSteps\` / \`--migration-skip-steps\` when you deploy. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.`,
    });
  });

  test("does not count a requested skip of a completed step that was renamed", async () => {
    const { client } = createStepsClient({
      existingWorkflow: madeFor(ORDER),
      listed: [earlierRun(FAILED)],
    });

    await expect(
      announce(client, {
        order: ["backfillUsers", "backfillInvoice", "recomputeTotals"],
        requested: ["backfillUser"],
      }),
    ).resolves.toMatchObject({
      rerunSteps: ["backfillInvoice"],
      migrationSkipSteps: ["backfillInvoice"],
      message: expect.stringContaining("every step runs again, including backfillInvoice"),
    });
  });

  test("offers no steps to skip while more can complete, and the deploy then names those too", async () => {
    const completesLater = runnerJob(1, WorkflowJobExecution_Status.RUNNING);
    const { client } = createStepsClient({
      existingWorkflow: madeFor(["backfillUser", "backfillInvoice"]),
      listed: [
        {
          ...earlierRun(FAILED, [
            runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
            completesLater,
          ]),
          earlierStatuses: [RUNNING, RUNNING],
        },
      ],
      run: { statuses: [SUCCESS], jobs: ALL_STEPS_SUCCEEDED },
    });

    const steps = await announce(client);

    expect(steps).toMatchObject({ nextDeploy: "rerun", completedSteps: ["backfillUser"] });
    expect(steps).not.toHaveProperty("rerunSteps");
    expect(steps).not.toHaveProperty("migrationSkipSteps");

    const notify = vi.fn((level: string) => {
      if (level === "info") completesLater.status = WorkflowJobExecution_Status.SUCCESS;
    });
    await run(client, { inProgress: { executionId: "exec-old" }, notify });

    expect(notify).toHaveBeenCalledWith(
      "warn",
      expect.stringContaining("including backfillUser, backfillInvoice, which already succeeded"),
      expect.any(String),
    );
  });

  test("does not present the list as complete when a step result cannot be read", async () => {
    const { client } = createStepsClient({
      existingWorkflow: madeFor(ORDER),
      listed: [
        earlierRun(CANCELED, [
          runnerJob(0, WorkflowJobExecution_Status.SUCCESS),
          { callIndex: 1, name: RUNNER, status: WorkflowJobExecution_Status.SUCCESS },
        ]),
      ],
    });

    const steps = await announce(client);

    expect(steps.completedSteps).toEqual(["backfillUser"]);
    expect(steps.message).toContain("could not be read, so steps that succeeded may be missing");
    expect(steps).not.toHaveProperty("rerunSteps");
    expect(steps).not.toHaveProperty("migrationSkipSteps");
  });

  test("says that the migration may not have started when no run of it is recorded", async () => {
    const { client } = createStepsClient({});

    const steps = await announce(client, { inProgress: {} });

    expect(steps).toMatchObject({
      nextDeploy: "rerun",
      message:
        "Migration tailordb/0003 cannot be resumed because no run of it is recorded, so it may not have started; every step runs again.",
      suggestion: expect.stringContaining("migration resolve --complete"),
    });
  });

  test("goes by a run it finds when the record does not name one", async () => {
    const { client } = createStepsClient({
      existingWorkflow: madeFor(ORDER),
      listed: [earlierRun(CANCELED)],
    });

    await expect(announce(client, { inProgress: {} })).resolves.toMatchObject({
      message: expect.stringContaining("because its earlier run was canceled"),
    });
  });

  test("shows the latest error of a step that failed again after a resume", async () => {
    const failure = (error: string) => ({
      callIndex: 0,
      name: RUNNER,
      status: WorkflowJobExecution_Status.FAILED,
      error,
    });
    const { client } = createStepsClient({
      existingWorkflow: madeFor(ORDER),
      listed: [earlierRun(FAILED, [failure("first"), failure("second")])],
    });

    await expect(announce(client)).resolves.toMatchObject({ error: "second" });
  });

  test("leaves the error out when the failed step's own error cannot be read", async () => {
    const { client } = createStepsClient({
      existingWorkflow: madeFor(ORDER),
      listed: [earlierRun(FAILED)],
    });
    const readFunctionExecution = assertDefined(
      client.getFunctionExecution.getMockImplementation(),
      "createStepsClient mocks getFunctionExecution",
    );
    client.getFunctionExecution.mockImplementation(async (request) => {
      if (request.executionId === "exec-old-fn-3") throw new ConnectError("lost", Code.Internal);
      return await readFunctionExecution(request);
    });

    const steps = await announce(client);

    expect(steps).toMatchObject({ resumesAt: "recomputeTotals", error: undefined });
    expect(steps.message).not.toContain("failed in the earlier run");
  });

  test("says that the earlier run could not be read instead of failing", async () => {
    const { client } = createStepsClient({ existingWorkflow: madeFor(ORDER) });
    client.getWorkflowExecution.mockRejectedValue(new ConnectError("boom", Code.Unavailable));

    await expect(announce(client)).resolves.toEqual({
      ...MIGRATION,
      nextDeploy: "unknown",
      message:
        "Migration tailordb/0003 is in progress, but its earlier run could not be read: [unavailable] boom",
      suggestion:
        "Check again with `tailor tailordb migration status --namespace tailordb --workspace-id=ws-1` before you deploy: a deploy runs completed steps again when you added, removed, renamed, or reordered steps, or when the earlier run was canceled or is no longer available.",
    });
  });

  test("does not report an error of the SDK itself as an unreadable run", async () => {
    const { client } = createStepsClient({ existingWorkflow: madeFor(ORDER) });
    const bug = new TypeError("not a function");
    client.getWorkflowExecution.mockRejectedValue(bug);

    await expect(announce(client)).rejects.toBe(bug);
  });
});

describe("removeMigrationWorkflowResources", () => {
  test("removes the workflow, both job functions, and the function", async () => {
    const { client, calls } = createStepsClient({ existingWorkflow: { id: "wf-old" } });

    await removeMigrationWorkflowResources(client, "ws-1", "tailordb", 3);

    expect(calls).toEqual([
      "getWorkflowByName",
      "deleteWorkflow",
      `deleteWorkflowJobFunction ${NAME}`,
      `deleteWorkflowJobFunction ${RUNNER}`,
      "deleteFunctionRegistry",
    ]);
  });

  test("names the job function it could not remove", async () => {
    const { client } = createStepsClient({ existingWorkflow: { id: "wf-old" } });
    client.deleteWorkflowJobFunction.mockImplementation(async (request) => {
      if (request.jobFunctionName === RUNNER) {
        throw new ConnectError("denied", Code.PermissionDenied);
      }
      return {};
    });

    await removeMigrationWorkflowResources(client, "ws-1", "tailordb", 3);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`'${RUNNER}'`));
  });
});

describe("assertNoActiveMigrationExecution", () => {
  test("passes when the temporary workflow no longer exists", async () => {
    const { client } = createStepsClient();

    await expect(
      assertNoActiveMigrationExecution(client, "ws-1", "tailordb", 3),
    ).resolves.toBeUndefined();
  });

  test("refuses while an execution of the migration is still running", async () => {
    const { client } = createStepsClient({
      existingWorkflow: { id: "wf-old" },
      listed: [
        { id: "exec-done", status: WorkflowExecution_Status.SUCCESS },
        { id: "exec-live", status: WorkflowExecution_Status.RUNNING },
      ],
    });

    await expect(
      assertNoActiveMigrationExecution(client, "ws-1", "tailordb", 3),
    ).rejects.toMatchObject({
      code: "MIGRATION_EXECUTION_ACTIVE",
      message: "Migration tailordb/0003 has an execution that is still running (exec-live).",
      suggestion: "Wait for it to finish, then run the command again.",
      context: { executionId: "exec-live" },
    });
  });

  test("passes when every execution of the migration has finished", async () => {
    const { client } = createStepsClient({
      existingWorkflow: { id: "wf-old" },
      listed: [
        { id: "exec-failed", status: WorkflowExecution_Status.FAILED },
        { id: "exec-done", status: WorkflowExecution_Status.SUCCESS },
      ],
    });

    await expect(
      assertNoActiveMigrationExecution(client, "ws-1", "tailordb", 3),
    ).resolves.toBeUndefined();
  });
});
