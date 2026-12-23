import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import {
  ExecutorJobStatus,
  ExecutorTargetType,
  ExecutorTriggerType,
} from "@tailor-platform/tailor-proto/executor_resource_pb";
import { aroundEach, describe, expect, test } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { triggerCommand, triggerExecutorWith } from "./trigger";
import type { OperatorClient } from "#/cli/platform/client";

function createClient() {
  return mockOperatorClient({
    triggerExecutor: {
      jobId: "job-1",
    },
  });
}

describe("triggerExecutor", () => {
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    client = createClient();
    platformLoginForTest({ workspaceId: testWorkspaceId });
    deps = fakeCliDeps({ client });
    await runTest();
  });

  function mockIncomingWebhookClient<K extends keyof OperatorClient = never>(
    overrides?: OperatorClientMocks<K>,
  ) {
    client = withOperatorClientMocks(
      withOperatorClientMocks(client, {
        getExecutorExecutor: {
          executor: {
            triggerType: ExecutorTriggerType.INCOMING_WEBHOOK,
            targetType: ExecutorTargetType.WEBHOOK,
          },
        },
      }),
      overrides,
    );
    deps.initOperatorClient.mockResolvedValue(client);
  }

  test("triggers a webhook executor by definition and forwards the payload", async () => {
    const result = await triggerExecutorWith(deps, {
      executor: {
        name: "my-executor",
        trigger: { kind: "incomingWebhook" },
      },
      payload: { message: "hello" },
    });

    expect(result).toEqual({ jobId: "job-1" });
    expect(client.triggerExecutor).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      executorName: "my-executor",
      payload: { message: "hello" },
    });
  });

  test("trigger command sends --data as the payload unchanged", async () => {
    mockIncomingWebhookClient();

    const result = await runCommand(
      triggerCommand,
      ["my-executor", "--data", '{"email":"a@example.com"}'],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.triggerExecutor).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      executorName: "my-executor",
      payload: { email: "a@example.com" },
    });
  });

  test.each([
    {
      name: "one value stays a string",
      headerArgs: ["X-Test: v1"],
      headers: { "x-test": "v1" },
    },
    {
      name: "a name given twice becomes a list in the given order",
      headerArgs: ["Accept: application/json", "Accept: text/html"],
      headers: { accept: ["application/json", "text/html"] },
    },
    {
      name: "names that differ only in letter case are one header",
      headerArgs: ["X-Request-Id: a", "x-request-id: b", "X-Other: c"],
      headers: { "x-request-id": ["a", "b"], "x-other": "c" },
    },
    {
      name: "a value keeps its own colons and is trimmed",
      headerArgs: ["Referer:  https://example.com:8080/a "],
      headers: { referer: "https://example.com:8080/a" },
    },
  ])("trigger command sends --header as headers ($name)", async ({ headerArgs, headers }) => {
    using stderr = captureStderr();
    mockIncomingWebhookClient();

    const result = await runCommand(
      triggerCommand,
      ["my-executor", ...headerArgs.flatMap((header) => ["--header", header])],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.triggerExecutor).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      executorName: "my-executor",
      payload: undefined,
      headers,
    });
    expect(stderr.output).not.toContain("not passed to the executor");
  });

  test("trigger command sends --data and --header together", async () => {
    mockIncomingWebhookClient();

    const result = await runCommand(
      triggerCommand,
      ["my-executor", "--data", '{"email":"a@example.com"}', "--header", "X-Test: v1"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.triggerExecutor).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      executorName: "my-executor",
      payload: { email: "a@example.com" },
      headers: { "x-test": "v1" },
    });
  });

  test("triggers a webhook executor by definition and forwards the headers", async () => {
    await triggerExecutorWith(deps, {
      executor: {
        name: "my-executor",
        trigger: { kind: "incomingWebhook" },
      },
      headers: { "x-request-id": "req-1", accept: ["application/json", "text/html"] },
    });

    expect(client.triggerExecutor).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      executorName: "my-executor",
      payload: undefined,
      headers: { "x-request-id": "req-1", accept: ["application/json", "text/html"] },
    });
  });

  test("rejects a payload for an executor whose trigger is not an incoming webhook", async () => {
    await expect(
      triggerExecutorWith(deps, {
        executor: {
          name: "scheduled-executor",
          trigger: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" },
        },
        // @ts-expect-error - the type also rejects a payload for a non-webhook trigger
        payload: { message: "hello" },
      }),
    ).rejects.toThrow(/The 'payload' option is only available for 'incomingWebhook' trigger type/);
    expect(client.triggerExecutor).not.toHaveBeenCalled();
  });

  test("rejects headers for an executor whose trigger is not an incoming webhook", async () => {
    await expect(
      triggerExecutorWith(deps, {
        executor: {
          name: "scheduled-executor",
          trigger: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" },
        },
        // @ts-expect-error - the type also rejects headers for a non-webhook trigger
        headers: { "x-request-id": "req-1" },
      }),
    ).rejects.toThrow(/The 'headers' option is only available for 'incomingWebhook' trigger type/);
    expect(client.triggerExecutor).not.toHaveBeenCalled();
  });

  test("trigger command fails with the documented code when the Platform does not find the executor", async () => {
    using _stderr = captureStderr();
    mockIncomingWebhookClient({
      getExecutorExecutor: () =>
        Promise.reject(new ConnectError("executor not found", Code.NotFound)),
    });

    const result = await runCommand(triggerCommand, ["my-executor"], { deps });

    expect(result.error).toMatchObject({
      code: "EXECUTOR_NOT_FOUND",
      message: "Executor 'my-executor' not found.",
      context: { executor: "my-executor" },
    });
    expect(client.getExecutorExecutor).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      name: "my-executor",
    });
    expect(client.triggerExecutor).not.toHaveBeenCalled();
  });

  test("trigger command wait with jsonMode emits only parseable JSON to stdout", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    mockIncomingWebhookClient({
      getExecutorJob: {
        job: {
          id: "job-1",
          executorName: "my-executor",
          status: ExecutorJobStatus.SUCCESS,
        },
      },
      listExecutorJobAttempts: {
        attempts: [],
        nextPageToken: "",
      },
    });

    await runCommand(
      triggerCommand,
      ["my-executor", "--wait", "--timeout", "1s", "--interval", "1ms"],
      { deps },
    );

    expect(JSON.parse(stdout.output)).toMatchObject({
      targetType: "WEBHOOK",
      attempts: 1,
      timedOut: false,
      lastError: null,
      job: {
        id: "job-1",
        executorName: "my-executor",
        status: "SUCCESS",
      },
    });
  });
});
