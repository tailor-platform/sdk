import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import { detectFunctionType } from "#/cli/function/detect";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import {
  awaitWorkflowRun,
  reclaimFinishedWorkflowRuns,
  startWorkflowRun,
} from "#/cli/workflow/workflow-run";
import { runWorkflowJobAsTemporaryWorkflowWith, type WorkflowJobRunProgressEvent } from "./run-job";
import { bundleWorkflowRunJobs } from "./run-jobs";

vi.mock("#/cli/config/config-loader", async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/workflow/workflow-run", async (importActual) => ({
  ...(await importActual<object>()),
  startWorkflowRun: vi.fn(),
  awaitWorkflowRun: vi.fn(),
  reclaimFinishedWorkflowRuns: vi.fn(),
}));

vi.mock("./run-jobs", () => ({ bundleWorkflowRunJobs: vi.fn() }));

vi.mock("#/cli/function/detect", () => ({ detectFunctionType: vi.fn() }));

const WORKSPACE_ID = "12345678-1234-4abc-8def-123456789012";
const started = {
  runId: "r00abc-xyz",
  name: "tmp-run-r00abc-xyz",
  functionNames: ["tmp-run-r00abc-xyz"],
  jobNames: {},
  workflowId: "wf-1",
  executionId: "exec-1",
};
const finished = {
  state: "finished" as const,
  result: { success: true, logs: "hi", result: "1" },
  jobExecutions: [],
};

describe("runWorkflowJobAsTemporaryWorkflow", () => {
  let file: string;
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    using tmp = tempDir("run-workflow-job-test-");
    file = path.join(tmp.dir, "jobs.ts");
    fs.writeFileSync(file, "export const greet = {};");
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        path: path.join(tmp.dir, "tailor.config.ts"),
        auth: { name: "auth", machineUsers: { admin: {} } },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
    platformLoginForTest({ workspaceId: WORKSPACE_ID });
    deps = fakeCliDeps({
      client: mockOperatorClient({ getAuthMachineUser: { machineUser: { id: "mu-1" } } }),
    });
    vi.mocked(detectFunctionType).mockResolvedValue({
      type: "workflow-job",
      name: "greet",
      exportName: "greet",
    });
    vi.mocked(bundleWorkflowRunJobs).mockResolvedValue({
      mainJobName: "greet",
      jobs: [{ jobName: "greet", code: "// greet" }],
    });
    vi.mocked(startWorkflowRun).mockReset().mockResolvedValue(started);
    vi.mocked(awaitWorkflowRun).mockReset().mockResolvedValue(finished);
    vi.mocked(reclaimFinishedWorkflowRuns)
      .mockReset()
      .mockResolvedValue({ removed: [], keptUnlabeled: [], removedUnlabeled: [], deferred: [] });
    await runTest();
  });

  const options = () => ({ file, machineUser: "admin" });

  test("returns the run's ids, job, logs, and result without printing", async () => {
    using stdout = captureStdout();
    using stderr = captureStderr();

    const run = await runWorkflowJobAsTemporaryWorkflowWith(deps, options());

    expect(run).toEqual({
      runId: started.runId,
      executionId: started.executionId,
      workspaceId: WORKSPACE_ID,
      jobName: "greet",
      success: true,
      logs: "hi",
      result: "1",
      jobExecutions: [],
    });
    expect(stdout.output + stderr.output).toBe("");
  });

  test("returns a failed job as a result with its error", async () => {
    vi.mocked(awaitWorkflowRun).mockResolvedValue({
      state: "finished",
      result: { success: false, logs: "", result: "", error: "boom" },
      jobExecutions: [],
    });

    const run = await runWorkflowJobAsTemporaryWorkflowWith(deps, options());

    expect(run).toMatchObject({ success: false, error: "boom" });
  });

  test("returns the job executions of the finished run", async () => {
    const jobExecution = {
      id: "job-1",
      kind: { type: "jobFunction" as const, name: "tmp-run-r00abc-xyz" },
      position: null,
      status: "SUCCESS" as const,
      executionId: "fe-1",
      startedAt: null,
      finishedAt: null,
      jobName: "greet",
      logs: "hi",
      result: "1",
    };
    vi.mocked(awaitWorkflowRun).mockResolvedValue({
      ...finished,
      jobExecutions: [jobExecution],
    });

    const run = await runWorkflowJobAsTemporaryWorkflowWith(deps, options());

    expect(run.jobExecutions).toEqual([jobExecution]);
  });

  test("reports bundling, the start with the ids, and the job executions of each poll", async () => {
    vi.mocked(awaitWorkflowRun).mockImplementation(async (params) => {
      params.onActive?.([]);
      return finished;
    });
    const events: WorkflowJobRunProgressEvent[] = [];

    await runWorkflowJobAsTemporaryWorkflowWith(deps, {
      ...options(),
      onProgress: (event) => events.push(event),
    });

    expect(events).toEqual([
      { type: "bundling", jobName: "greet" },
      {
        type: "started",
        runId: started.runId,
        executionId: started.executionId,
        workspaceId: WORKSPACE_ID,
      },
      { type: "running", jobExecutions: [] },
    ]);
  });

  test("names the job of each execution in a running event", async () => {
    vi.mocked(startWorkflowRun).mockResolvedValue({
      ...started,
      jobNames: { "tmp-run-r00abc-xyz": "greet" },
    });
    vi.mocked(awaitWorkflowRun).mockImplementation(async (params) => {
      params.onActive?.([
        {
          id: "job-1",
          kind: { type: "jobFunction", name: "tmp-run-r00abc-xyz" },
          position: null,
          status: "RUNNING",
          executionId: "fe-1",
          startedAt: null,
          finishedAt: null,
        },
      ]);
      return finished;
    });
    const events: WorkflowJobRunProgressEvent[] = [];

    await runWorkflowJobAsTemporaryWorkflowWith(deps, {
      ...options(),
      onProgress: (event) => events.push(event),
    });

    expect(events.at(-1)).toMatchObject({ jobExecutions: [{ id: "job-1", jobName: "greet" }] });
  });

  test.each([
    { call: "a call that follows progress", onProgress: () => {}, readLiveJobs: true },
    { call: "a call that does not", onProgress: undefined, readLiveJobs: false },
  ])("reads the jobs of a going run for $call", async ({ onProgress, readLiveJobs }) => {
    await runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), onProgress });

    expect(awaitWorkflowRun).toHaveBeenCalledWith(expect.objectContaining({ readLiveJobs }));
  });

  test("returns the warnings the run reports", async () => {
    vi.mocked(reclaimFinishedWorkflowRuns).mockResolvedValue({
      removed: [],
      keptUnlabeled: [{ kind: "function", name: "tmp-run-r1" }],
      removedUnlabeled: [],
      deferred: [],
    });
    using _stderr = captureStderr();

    const run = await runWorkflowJobAsTemporaryWorkflowWith(deps, options());

    expect(run.warnings).toEqual([expect.objectContaining({ type: "unlabeledRunResourcesKept" })]);
  });

  test.each([[5], ["text"], [[1]]])(
    "refuses the argument %j, which is not an object, before connecting",
    async (arg) => {
      await expect(
        runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), arg }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_RUN_ARG_NOT_OBJECT",
      });
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
    },
  );

  test.each([{ timeoutMs: -1 }, { timeoutMs: 0 }, { timeoutMs: 5000.5 }, { pollIntervalMs: 0 }])(
    "refuses %o before connecting",
    async (invalid) => {
      await expect(
        runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), ...invalid }),
      ).rejects.toMatchObject({
        code: "OPTIONS_INVALID",
      });
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
    },
  );

  test("rejects with the signal's reason and starts nothing when it has already aborted", async () => {
    const reason = new Error("stop");

    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, {
        ...options(),
        signal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test.each([
    { waiting: "the config is loaded", step: loadConfigFile },
    { waiting: "the job is detected", step: detectFunctionType },
    { waiting: "the jobs are bundled", step: bundleWorkflowRunJobs },
  ])("rejects without waiting on when the signal aborts while $waiting", async ({ step }) => {
    const controller = new AbortController();
    const reason = new Error("stop");
    vi.mocked(step).mockImplementationOnce(() => {
      queueMicrotask(() => controller.abort(reason));
      return new Promise<never>(() => {});
    });

    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test("cuts off a read of the sweep that never answers when the signal aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    vi.mocked(reclaimFinishedWorkflowRuns).mockImplementationOnce(async ({ client }) => {
      queueMicrotask(() => controller.abort(reason));
      await client.listWorkflows({});
      return { removed: [], keptUnlabeled: [], removedUnlabeled: [], deferred: [] };
    });
    deps = fakeCliDeps({
      client: mockOperatorClient({
        getAuthMachineUser: { machineUser: { id: "mu-1" } },
        listWorkflows: async (_request, callOptions) => await neverAnswers(callOptions?.signal),
      }),
    });

    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test("refuses a read-only profile before anything is touched", async () => {
    platformLoginForTest({
      profiles: { ro: { workspaceId: WORKSPACE_ID, readonly: true } },
    });

    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), profile: "ro" }),
    ).rejects.toMatchObject({
      code: "PROFILE_READONLY",
    });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
    expect(reclaimFinishedWorkflowRuns).not.toHaveBeenCalled();
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test("refuses an argument that cannot be serialized before anything is touched", async () => {
    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, {
        ...options(),
        arg: { amount: 1n as unknown as number },
      }),
    ).rejects.toMatchObject({ code: "WORKFLOW_RUN_ARG_NOT_OBJECT" });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test("refuses an argument that is not serialized as an object", async () => {
    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), arg: new Date(0) }),
    ).rejects.toMatchObject({ code: "WORKFLOW_RUN_ARG_NOT_OBJECT" });
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test("refuses an argument that serializes to nothing", async () => {
    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, {
        ...options(),
        arg: { toJSON: () => undefined as never },
      }),
    ).rejects.toMatchObject({ code: "WORKFLOW_RUN_ARG_NOT_OBJECT" });
    expect(startWorkflowRun).not.toHaveBeenCalled();
  });

  test.each([
    { invalid: { timeoutMs: 1.5 }, option: "`timeoutMs`" },
    { invalid: { timeoutMs: 0 }, option: "`timeoutMs`" },
    { invalid: { pollIntervalMs: 0 }, option: "`pollIntervalMs`" },
  ])("names the option in the refusal of $invalid", async ({ invalid, option }) => {
    await expect(
      runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), ...invalid }),
    ).rejects.toThrow(option);
  });

  test("starts the run with the argument as it was when the call was made", async () => {
    const arg = { orderId: "a" };

    const running = runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), arg });
    arg.orderId = "b";
    await running;

    expect(startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({ arg: { orderId: "a" } }),
    );
  });

  test("stops waiting for the run when the signal aborts", async () => {
    const { signal } = new AbortController();

    await runWorkflowJobAsTemporaryWorkflowWith(deps, { ...options(), signal });

    expect(awaitWorkflowRun).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });
});
