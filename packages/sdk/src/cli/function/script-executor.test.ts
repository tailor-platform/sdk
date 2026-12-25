import { getEventListeners } from "node:events";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  FunctionExecution_Status,
  FunctionExecutionSchema,
  FunctionLogEntrySchema,
} from "@tailor-platform/tailor-proto/function_resource_pb";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import {
  waitForExecution,
  executeScript,
  executeScriptReportingStart,
  DEFAULT_POLL_INTERVAL,
  type ScriptExecutionOptions,
} from "./script-executor";
import type { OperatorClient } from "#/cli/platform/client";
import type { AuthInvoker } from "@tailor-platform/tailor-proto/auth_resource_pb";
import type { ExecScriptResponseSchema } from "@tailor-platform/tailor-proto/function_pb";

// Mock client factory
function createMockClient<K extends keyof OperatorClient = never>(
  overrides?: OperatorClientMocks<K>,
) {
  const client = mockOperatorClient({ execScript: {}, getFunctionExecution: {} });
  return withOperatorClientMocks(client, overrides);
}

// Mock auth invoker
const mockAuthInvoker: AuthInvoker = {
  namespace: "test-auth",
  machineUserName: "test-machine-user",
} as AuthInvoker;

type ExecutionResponse = ReturnType<typeof execution>;

function execution(status: FunctionExecution_Status, logs: string, result: string) {
  const logEntries = logs
    ? logs.split("\n").map((message) => create(FunctionLogEntrySchema, { message }))
    : [];
  return { execution: create(FunctionExecutionSchema, { status, logEntries, result }) };
}

describe("waitForExecution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    [FunctionExecution_Status.SUCCESS, "test logs", '{"success":true}'],
    [FunctionExecution_Status.FAILED, "error logs", "Error: something went wrong"],
    [FunctionExecution_Status.CANCELED, "canceled logs", "Execution canceled"],
  ])("returns immediately when execution is %s", async (status, logs, result) => {
    const client = createMockClient({
      getFunctionExecution: execution(status, logs, result),
    });

    const outcome = await waitForExecution(client, "workspace-1", "exec-1");

    expect(outcome.status).toBe(status);
    expect(outcome.logs).toBe(logs);
    expect(outcome.result).toBe(result);
  });

  test("calls getFunctionExecution with the expected arguments", async () => {
    const client = createMockClient({
      getFunctionExecution: execution(FunctionExecution_Status.SUCCESS, "test logs", "{}"),
    });

    await waitForExecution(client, "workspace-1", "exec-1");

    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);
    expect(client.getFunctionExecution).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      executionId: "exec-1",
    });
  });

  test("throws error when execution is not found", async () => {
    const client = createMockClient({
      getFunctionExecution: () =>
        Promise.reject(new ConnectError("execution not found", Code.NotFound)),
    });

    await expect(waitForExecution(client, "workspace-1", "exec-1")).rejects.toMatchObject({
      code: "FUNCTION_EXECUTION_NOT_FOUND",
      message: "Execution 'exec-1' not found.",
      context: { executionId: "exec-1" },
    });
  });

  test("polls until execution completes", async () => {
    const client = createMockClient();
    client.getFunctionExecution
      .mockResolvedValueOnce(execution(FunctionExecution_Status.RUNNING, "", ""))
      .mockResolvedValueOnce(execution(FunctionExecution_Status.RUNNING, "partial logs", ""))
      .mockResolvedValueOnce(
        execution(FunctionExecution_Status.SUCCESS, "final logs", '{"done":true}'),
      );

    const resultPromise = waitForExecution(client, "workspace-1", "exec-1", 100);

    // First call - RUNNING
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);

    // Wait for first poll interval
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);

    // Wait for second poll interval
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(3);

    const result = await resultPromise;
    expect(result.status).toBe(FunctionExecution_Status.SUCCESS);
    expect(result.logs).toBe("final logs");
  });

  test("polls through suspended and canceling states until cancellation completes", async () => {
    const client = createMockClient();
    client.getFunctionExecution
      .mockResolvedValueOnce(execution(FunctionExecution_Status.SUSPEND, "", ""))
      .mockResolvedValueOnce(execution(FunctionExecution_Status.CANCELING, "", ""))
      .mockResolvedValueOnce(
        execution(FunctionExecution_Status.CANCELED, "canceled logs", "Execution canceled"),
      );

    const resultPromise = waitForExecution(client, "workspace-1", "exec-1", 100);

    await vi.advanceTimersByTimeAsync(0);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(100);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(3);

    await expect(resultPromise).resolves.toMatchObject({
      status: FunctionExecution_Status.CANCELED,
      logs: "canceled logs",
      result: "Execution canceled",
    });
  });

  test("uses default poll interval", async () => {
    const client = createMockClient();
    client.getFunctionExecution
      .mockResolvedValueOnce(execution(FunctionExecution_Status.RUNNING, "", ""))
      .mockResolvedValueOnce(execution(FunctionExecution_Status.SUCCESS, "done", ""));

    const resultPromise = waitForExecution(client, "workspace-1", "exec-1");

    // First call
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);

    // Should wait for DEFAULT_POLL_INTERVAL before next call
    await vi.advanceTimersByTimeAsync(DEFAULT_POLL_INTERVAL - 1);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);

    await resultPromise;
  });

  test("takes the poll interval and a signal as options, leaving no timer or listener behind", async () => {
    const controller = new AbortController();
    const client = createMockClient({
      getFunctionExecution: execution(FunctionExecution_Status.RUNNING, "", ""),
    });

    const resultPromise = waitForExecution(client, "workspace-1", "exec-1", {
      pollInterval: 100,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    controller.abort("stopped");

    await expect(resultPromise).rejects.toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);
  });

  test("rejects with the reason of a signal that aborted before the call, without a poll", async () => {
    const client = createMockClient();

    await expect(
      waitForExecution(client, "workspace-1", "exec-1", { signal: AbortSignal.abort("stopped") }),
    ).rejects.toBe("stopped");
    expect(client.getFunctionExecution).not.toHaveBeenCalled();
  });

  test("rejects with the signal's reason when it aborts the poll in flight", async () => {
    const controller = new AbortController();
    const client = createMockClient({
      getFunctionExecution: (_request, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new ConnectError("the operation was aborted", Code.Canceled)),
          );
          controller.abort("stopped");
        }),
    });

    await expect(
      waitForExecution(client, "workspace-1", "exec-1", { signal: controller.signal }),
    ).rejects.toBe("stopped");
  });
});

describe("executeScript", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createExecScriptMockClient(
    execResult: ExecutionResponse,
    execScriptResponse: MessageInitShape<typeof ExecScriptResponseSchema> = {
      executionId: "exec-123",
    },
  ) {
    return createMockClient({
      execScript: execScriptResponse,
      getFunctionExecution: execResult,
    });
  }

  test("executes script and returns success result", async () => {
    const client = createExecScriptMockClient(
      execution(
        FunctionExecution_Status.SUCCESS,
        "Script executed successfully",
        '{"data":"test"}',
      ),
    );

    const result = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "export function main() { return { success: true }; }",
      arg: { input: "value" },
      invoker: mockAuthInvoker,
    });

    expect(result.success).toBe(true);
    expect(result.logs).toBe("Script executed successfully");
    expect(result.result).toBe('{"data":"test"}');
    expect(result.error).toBeUndefined();

    expect(client.execScript).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "export function main() { return { success: true }; }",
      arg: '{"input":"value"}',
      invoker: mockAuthInvoker,
    });
  });

  test("reports the execution ID once the script is accepted, before waiting for it", async () => {
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.SUCCESS, "", ""));
    const onStart = vi.fn(() => {
      expect(client.getFunctionExecution).not.toHaveBeenCalled();
    });

    await executeScriptReportingStart({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "code",
      invoker: mockAuthInvoker,
      onStart,
    });

    expect(onStart).toHaveBeenCalledExactlyOnceWith("exec-123");
  });

  test("executes script with default empty arg", async () => {
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.SUCCESS, "", ""));

    await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "code",
      invoker: mockAuthInvoker,
    });

    expect(client.execScript).toHaveBeenCalledWith(expect.objectContaining({ arg: "{}" }));
  });

  test("accepts options typed as the bare ScriptExecutionOptions", async () => {
    const client = createMockClient({
      execScript: { executionId: "exec-123" },
      getFunctionExecution: execution(FunctionExecution_Status.SUCCESS, "", ""),
    });

    // Regression: a typed-out options object must stay assignable to
    // executeScript's parameter (arg is Jsonifiable, usable on its own).
    const options: ScriptExecutionOptions = {
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "code",
      arg: { a: 1 },
      invoker: mockAuthInvoker,
    };

    const result = await executeScript(options);
    expect(result.success).toBe(true);
  });

  test("returns failure result when script fails", async () => {
    const client = createExecScriptMockClient(
      execution(
        FunctionExecution_Status.FAILED,
        "Error: TypeError: undefined is not a function",
        "Script execution failed",
      ),
    );

    const result = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "failing-script.js",
      code: "invalid code",
      invoker: mockAuthInvoker,
    });

    expect(result.success).toBe(false);
    expect(result.logs).toBe("Error: TypeError: undefined is not a function");
    expect(result.result).toBe("Script execution failed");
    expect(result.error).toBe("Script execution failed");
  });

  test("returns error message when logs and result are empty", async () => {
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.FAILED, "", ""));

    const result = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "empty-error-script.js",
      code: "code",
      invoker: mockAuthInvoker,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Script execution failed with unknown error");
  });

  test("returns a cancellation error when a canceled execution has no result", async () => {
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.CANCELED, "", ""));

    const result = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "canceled-script.js",
      code: "code",
      invoker: mockAuthInvoker,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Script execution was canceled");
  });

  test("uses custom poll interval", async () => {
    const client = createMockClient({ execScript: { executionId: "exec-123" } });
    client.getFunctionExecution
      .mockResolvedValueOnce(execution(FunctionExecution_Status.RUNNING, "", ""))
      .mockResolvedValueOnce(execution(FunctionExecution_Status.SUCCESS, "", ""));

    const customPollInterval = 500;
    const resultPromise = executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "code",
      invoker: mockAuthInvoker,
      pollInterval: customPollInterval,
    });

    // Initial call
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);

    // Should wait for custom interval
    await vi.advanceTimersByTimeAsync(customPollInterval - 1);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);

    await resultPromise;
  });

  test("uses response.result as fallback when execution result is empty", async () => {
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.FAILED, "", ""), {
      executionId: "exec-123",
      result: "compilation error: invalid syntax",
    });

    const result = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "invalid code",
      invoker: mockAuthInvoker,
    });

    expect(result.success).toBe(false);
    expect(result.result).toBe("compilation error: invalid syntax");
    expect(result.error).toBe("compilation error: invalid syntax");
  });

  test.each([
    {
      sent: "a large script and argument that fit",
      code: "<".repeat(1_900_000),
      arg: "a".repeat(2_000_000),
      blamed: "result",
    },
    {
      sent: "a name, script, and argument that reach the limit together",
      code: "あ".repeat(699_000),
      arg: "あ".repeat(698_759),
      blamed: "request",
    },
    {
      sent: "an argument that reaches the limit once escaped",
      code: "code",
      arg: "<>&\u2028\u2029".repeat(145_000),
      blamed: "request",
    },
  ])("blames the $blamed for a size error after $sent", async ({ code, arg, blamed }) => {
    const platformError =
      "Execution aborted due to out of range. Please check the length of the script and arguments.";
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.FAILED, "", ""), {
      executionId: "exec-123",
      result: platformError,
    });

    const { result, error } = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code,
      arg,
      invoker: mockAuthInvoker,
    });

    const expected = {
      result:
        "The script finished, but its result and logs together are larger than the 4 MiB that can be returned.",
      request: platformError,
    }[blamed];
    expect({ result, error }).toEqual({ result: expected, error: expected });
  });

  test("includes response.result in error details alongside execution result", async () => {
    const client = createExecScriptMockClient(
      execution(FunctionExecution_Status.FAILED, "runtime error log", "execution failed"),
      { executionId: "exec-123", result: "initial error info" },
    );

    const result = await executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "code",
      invoker: mockAuthInvoker,
    });

    expect(result.success).toBe(false);
    expect(result.result).toBe("execution failed");
    expect(result.error).toBe("execution failed");
  });

  test("propagates execScript errors", async () => {
    const client = createMockClient({
      execScript: () => Promise.reject(new Error("API error")),
    });

    await expect(
      executeScript({
        client,
        workspaceId: "workspace-1",
        name: "test-script.js",
        code: "code",
        invoker: mockAuthInvoker,
      }),
    ).rejects.toThrow("API error");
  });

  test.each([
    { when: "before the call", abortedBefore: true, execScriptCalls: 0 },
    { when: "while the script starts", abortedBefore: false, execScriptCalls: 1 },
  ])(
    "rejects with the signal's reason when it aborts $when",
    async ({ abortedBefore, execScriptCalls }) => {
      const controller = new AbortController();
      if (abortedBefore) controller.abort("stopped");
      const client = createMockClient({
        execScript: (_request, options) =>
          new Promise((_resolve, reject) => {
            const cancel = () =>
              reject(new ConnectError("the operation was aborted", Code.Canceled));
            if (options?.signal?.aborted) cancel();
            options?.signal?.addEventListener("abort", cancel);
            controller.abort("stopped");
          }),
      });

      await expect(
        executeScript({
          client,
          workspaceId: "workspace-1",
          name: "test-script.js",
          code: "code",
          invoker: mockAuthInvoker,
          signal: controller.signal,
        }),
      ).rejects.toBe("stopped");
      expect(client.execScript).toHaveBeenCalledTimes(execScriptCalls);
    },
  );

  test("stops waiting for the script when the signal aborts", async () => {
    const controller = new AbortController();
    const client = createExecScriptMockClient(execution(FunctionExecution_Status.RUNNING, "", ""));

    const resultPromise = executeScript({
      client,
      workspaceId: "workspace-1",
      name: "test-script.js",
      code: "code",
      invoker: mockAuthInvoker,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort("stopped");

    await expect(resultPromise).rejects.toBe("stopped");
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(1);
  });
});
