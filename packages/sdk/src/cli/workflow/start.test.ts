import { stripVTControlCharacters } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { resumeCommand, resumeWorkflowWith } from "#/cli/commands/workflow/resume";
import { startCommand } from "#/cli/commands/workflow/start";
import { loadConfigFile } from "#/cli/config/config-loader";
import {
  captureStderr,
  captureStdout,
  captureStdoutStream,
} from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { resolveWorkflow } from "./get";
import { startWorkflowByName, startWorkflowWith } from "./start";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  WorkflowExecutionSchema,
  WorkflowJobExecutionSchema,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("./get", () => ({
  resolveWorkflow: vi.fn(),
}));

function executionResponse(
  status: WorkflowExecution_Status,
  jobExecutions: MessageInitShape<typeof WorkflowJobExecutionSchema>[] = [],
): { execution: MessageInitShape<typeof WorkflowExecutionSchema> } {
  return {
    execution: {
      id: "execution-1",
      workflowName: "legacy-workflow",
      status,
      jobExecutions,
    },
  };
}

function createClient() {
  return mockOperatorClient({
    getApplication: {
      application: {
        authNamespace: "auth-ns",
      },
    },
    getWorkflowExecution: executionResponse(WorkflowExecution_Status.SUCCESS),
    getFunctionExecution: {},
    startWorkflow: {
      executionId: "execution-1",
    },
    resumeWorkflowExecution: { executionId: "execution-1" },
  });
}

function runWaitCommand(deps: FakeCliDeps, command: "start" | "resume", ...flags: string[]) {
  return command === "start"
    ? runCommand(
        startCommand,
        ["legacy-workflow", "--machine-user", "legacy-user", "--wait", ...flags],
        { deps },
      )
    : runCommand(resumeCommand, ["execution-1", "--wait", ...flags], { deps });
}

describe("startWorkflow", () => {
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;
  const waitHandles = [
    {
      handle: "startWorkflow",
      start: () =>
        startWorkflowWith(deps, {
          workflow: { name: "legacy-workflow", mainJob: { body: () => undefined } },
          invoker: "typed-user",
        }),
    },
    {
      handle: "resumeWorkflow",
      start: () => resumeWorkflowWith(deps, { executionId: "execution-1" }),
    },
  ];

  aroundEach(async (runTest) => {
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      plugins: [],
      config: {
        name: "my-app",
      },
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);

    client = createClient();
    platformLoginForTest({ workspaceId: testWorkspaceId });
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "legacy-user");
    deps = fakeCliDeps({ client });

    vi.mocked(resolveWorkflow).mockImplementation(async (_client, _workspaceId, workflowName) => {
      return {
        id: `id:${workflowName}`,
      } as never;
    });
    await runTest();
  });

  test("typed shape resolves auth namespace from config and sends proto credentials", async () => {
    await startWorkflowWith(deps, {
      workflow: {
        name: "typed-workflow",
        mainJob: {
          body: () => undefined,
        },
      },
      invoker: "typed-user",
    });

    expect(loadConfigFile).toHaveBeenCalledTimes(1);
    expect(client.getApplication).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      applicationName: "my-app",
    });
    expect(client.startWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "id:typed-workflow",
        authInvoker: expect.objectContaining({
          namespace: "auth-ns",
          machineUserName: "typed-user",
        }),
      }),
    );
  });

  test("typed shape falls back to external auth config name", async () => {
    vi.mocked(loadConfigFile).mockResolvedValueOnce({
      kind: "config",
      plugins: [],
      config: {
        name: "my-app",
        auth: { name: "external-auth", external: true },
      },
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
    client.getApplication.mockResolvedValueOnce({
      application: {},
    });

    await startWorkflowWith(deps, {
      workflow: {
        name: "typed-workflow",
        mainJob: {
          body: () => undefined,
        },
      },
      invoker: "typed-user",
    });

    expect(client.startWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "id:typed-workflow",
        authInvoker: expect.objectContaining({
          namespace: "external-auth",
          machineUserName: "typed-user",
        }),
      }),
    );
  });

  test("throws when neither the deployed app nor the config has an auth namespace", async () => {
    client.getApplication.mockResolvedValueOnce({
      application: {},
    });

    await expect(
      startWorkflowWith(deps, {
        workflow: {
          name: "typed-workflow",
          mainJob: {
            body: () => undefined,
          },
        },
        invoker: "typed-user",
      }),
    ).rejects.toThrow("my-app does not have an auth configuration");
    expect(client.startWorkflow).not.toHaveBeenCalled();
  });

  test("start command with jsonMode emits only parseable JSON to stdout", async () => {
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(startCommand, ["legacy-workflow", "--machine-user", "legacy-user"], { deps });

    expect(JSON.parse(stdout.output)).toEqual({ executionId: "execution-1" });
    expect(stderr.output).not.toBe("");
  });

  test("start command wait with jsonMode emits only parseable JSON to stdout", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runWaitCommand(
      deps,
      "start",
      "--until",
      "success",
      "--timeout",
      "1s",
      "--interval",
      "1ms",
    );

    expect(JSON.parse(stdout.output)).toMatchObject({
      id: "execution-1",
      workflowName: "legacy-workflow",
      status: "SUCCESS",
      statusClass: "success",
      attempts: 1,
      timedOut: false,
      lastError: null,
    });
  });

  test.each(["start", "resume"] as const)(
    "%s prints the wait result before reporting failure",
    async (command) => {
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();
      client.getWorkflowExecution.mockResolvedValue(
        executionResponse(WorkflowExecution_Status.FAILED),
      );
      const result = await runWaitCommand(deps, command);
      expect(result.success).toBe(false);
      expect(JSON.parse(stdout.output)).toMatchObject({ id: "execution-1", status: "FAILED" });
      expect(client.getWorkflowExecution).toHaveBeenCalledTimes(1);
    },
  );

  test.each(["start", "resume"] as const)(
    "%s shows refetched status with human logs",
    async (command) => {
      using stdout = captureStdoutStream();
      using _stderr = captureStderr();
      using _json = jsonMode(false);
      client.getWorkflowExecution
        .mockResolvedValueOnce(executionResponse(WorkflowExecution_Status.SUCCESS))
        .mockResolvedValue(executionResponse(WorkflowExecution_Status.FAILED));
      const result = await runWaitCommand(deps, command, "--logs");
      expect(result.success).toBe(true);
      expect(stdout.output).toContain("FAILED");
    },
  );

  test.each(["start", "resume"] as const)(
    "%s includes job details in JSON logs",
    async (command) => {
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();
      client.getWorkflowExecution.mockResolvedValue(
        executionResponse(WorkflowExecution_Status.SUCCESS, [
          {
            id: "job-1",
            stackedJobName: "main",
            status: 0,
            executionId: "",
            kind: { case: "jobFunction", value: { name: "main" } },
          },
        ]),
      );
      const result = await runWaitCommand(deps, command, "--logs");
      expect(result.success).toBe(true);
      expect(JSON.parse(stdout.output)).toMatchObject({
        status: "SUCCESS",
        jobDetails: [{ id: "job-1", kind: { type: "jobFunction", name: "main" } }],
      });
    },
  );

  test.each(["start", "resume"] as const)(
    "%s prints the warning of a log lookup and returns it in its JSON output",
    async (command) => {
      using stderr = captureStderr();
      using stdout = captureStdout();
      using _json = jsonMode();
      client.getWorkflowExecution.mockResolvedValue(
        executionResponse(WorkflowExecution_Status.SUCCESS, [
          {
            id: "job-1",
            stackedJobName: "main",
            status: 0,
            executionId: "function-execution-1",
            kind: { case: "jobFunction", value: { name: "main" } },
          },
        ]),
      );
      client.getFunctionExecution.mockRejectedValue(
        new ConnectError("try later", Code.Unavailable),
      );
      const message =
        "Could not fetch logs for function execution 'function-execution-1': [unavailable] try later";

      await runWaitCommand(deps, command, "--logs");

      expect(stripVTControlCharacters(stderr.output)).toContain(message);
      expect(JSON.parse(stdout.output)).toMatchObject({
        warnings: [{ type: "workflowLogsNotFetched", message }],
      });
    },
  );

  test.each(["start", "resume"] as const)(
    "%s renders the wait's progress and outcome",
    async (command) => {
      using stderr = captureStderr();
      using _stdout = captureStdout();
      using _json = jsonMode(false);

      await runWaitCommand(deps, command, "--until", "success", "--interval", "1ms");

      expect(stderr.output).toContain("Status: SUCCESS");
      expect(stderr.output).toContain("Completed: SUCCESS");
    },
  );

  test.each(waitHandles)(
    "the wait of $handle prints nothing and reports its progress",
    async ({ start }) => {
      using stderr = captureStderr();
      using _json = jsonMode(false);
      const { wait } = await start();
      const statuses: string[] = [];

      await wait({
        until: "success",
        onProgress: (event) => {
          if (event.type === "statusChanged") statuses.push(event.status);
        },
      });

      expect(statuses).toEqual(["SUCCESS"]);
      expect(stderr.output).toBe("");
    },
  );

  test.each(waitHandles)(
    "the wait of $handle prints its progress when showProgress asks, with no warning without onProgress",
    async ({ start }) => {
      using stderr = captureStderr();
      using _json = jsonMode(false);
      const { wait } = await start();

      // oxlint-disable-next-line typescript/no-deprecated -- pins what the deprecated option still prints
      await wait({ until: "success", showProgress: true });

      expect(stderr.output).toContain("Completed: SUCCESS");
      expect(stderr.output).not.toContain("A progress listener failed");
    },
  );

  test.each(waitHandles)("the wait of $handle stops when its signal aborts", async ({ start }) => {
    const { wait } = await start();

    await expect(wait({ signal: AbortSignal.abort("stopped") })).rejects.toBe("stopped");
    expect(client.getWorkflowExecution).not.toHaveBeenCalled();
  });

  test("uses machine user from profile default when --machine-user flag is absent", async () => {
    platformLoginForTest({
      profiles: { dev: { workspaceId: testWorkspaceId, machineUser: "profile-bot" } },
    });
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", undefined);

    await startWorkflowByName(deps, { name: "my-workflow", profile: "dev" });

    expect(client.startWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        authInvoker: expect.objectContaining({ machineUserName: "profile-bot" }),
      }),
    );
  });

  test("forwards the machineUser option to machine user resolution", async () => {
    await startWorkflowByName(deps, { name: "my-workflow", machineUser: "flag-bot" });

    expect(client.startWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        authInvoker: expect.objectContaining({ machineUserName: "flag-bot" }),
      }),
    );
  });

  test("throws when no machine user source is available", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", undefined);

    await expect(startWorkflowByName(deps, { name: "my-workflow" })).rejects.toThrow(
      "Machine user is required",
    );
  });
});
