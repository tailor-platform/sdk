import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { Condition_Operator, type Filter } from "@tailor-platform/tailor-proto/resource_pb";
import {
  Sandbox_Status,
  SandboxExecution_Status,
  SandboxExecutionSchema,
  SandboxSchema,
} from "@tailor-platform/tailor-proto/sandbox_resource_pb";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient, type OperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { destroyCommand } from "./destroy";
import {
  executionsCommand,
  getSandboxExecutionWith,
  listSandboxExecutionsWith,
} from "./executions";
import { getSandboxWith } from "./get";
import { listSandboxesWith } from "./list";
import type { OperatorClient } from "#/cli/platform/client";

vi.mock("#/cli/ui/prompt", () => ({
  prompt: { confirm: vi.fn() },
}));

const workspaceId = "12345678-1234-4abc-8def-123456789012";
const sandboxId = "0b9d6c1e-6f3a-4c55-9a3e-2f1d2c3b4a5e";

const kept = create(SandboxSchema, {
  id: sandboxId,
  workspaceId,
  name: "chat-123",
  template: "universal",
  status: Sandbox_Status.SUSPENDED,
});

function setup<K extends keyof OperatorClient>(methods: OperatorClientMocks<K>) {
  platformLoginForTest({ workspaceId });
  const client = mockOperatorClient(methods);
  return { client, deps: fakeCliDeps({ client }) };
}

/**
 * The status conditions of a filter, flattened.
 * @param filter - Filter sent in a request
 * @returns [operator, value] pairs
 */
function statusConditions(filter: Filter | undefined): [Condition_Operator, unknown][] {
  if (!filter) return [];
  const own: [Condition_Operator, unknown][] =
    filter.condition?.field === "status"
      ? [[filter.condition.operator, filter.condition.value?.kind.value]]
      : [];
  return [...own, ...[...filter.and, ...filter.or].flatMap(statusConditions)];
}

beforeEach(() => {
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});

describe("listSandboxes", () => {
  test("leaves destroyed sandboxes out by default", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [kept], nextPageToken: "" } });

    const listed = await listSandboxesWith(deps);

    expect(listed).toMatchObject([{ id: sandboxId, name: "chat-123", status: "SUSPENDED" }]);
    const [req] = client.listSandboxes.mock.calls[0]!;
    expect(statusConditions(req.filter as Filter)).toEqual([
      [Condition_Operator.LT, Sandbox_Status.DESTROYED],
      [Condition_Operator.GT, Sandbox_Status.DESTROYED],
    ]);
  });

  test("lists every sandbox with all", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [], nextPageToken: "" } });

    await listSandboxesWith(deps, { all: true });

    expect(client.listSandboxes.mock.calls[0]![0].filter).toBeUndefined();
  });

  test("filters by the status asked for, case ignored", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [], nextPageToken: "" } });

    await listSandboxesWith(deps, { status: "destroyed", all: false });

    expect(statusConditions(client.listSandboxes.mock.calls[0]![0].filter as Filter)).toEqual([
      [Condition_Operator.EQ, Sandbox_Status.DESTROYED],
    ]);
  });

  test("rejects a status that does not exist", async () => {
    const { deps } = setup({ listSandboxes: { sandboxes: [], nextPageToken: "" } });

    await expect(listSandboxesWith(deps, { status: "sleeping" })).rejects.toMatchObject({
      code: "SANDBOX_STATUS_INVALID",
    });
  });

  test("rejects an empty status instead of listing without a filter", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [], nextPageToken: "" } });

    await expect(listSandboxesWith(deps, { status: "" })).rejects.toMatchObject({
      code: "SANDBOX_STATUS_INVALID",
    });
    expect(client.listSandboxes).not.toHaveBeenCalled();
  });
});

describe("getSandbox", () => {
  test("reads a sandbox by ID", async () => {
    const { client, deps } = setup({ getSandbox: { sandbox: kept } });

    await expect(getSandboxWith(deps, { sandboxId })).resolves.toMatchObject({ name: "chat-123" });
    expect(client.getSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId, sandboxId }),
    );
  });

  test("finds a sandbox by name among the ones not destroyed", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [kept], nextPageToken: "" } });

    await expect(getSandboxWith(deps, { name: "chat-123" })).resolves.toMatchObject({
      id: sandboxId,
    });
    const filter = client.listSandboxes.mock.calls[0]![0].filter as Filter;
    expect(filter.and[0]!.condition).toMatchObject({
      field: "name",
      operator: Condition_Operator.EQ,
      value: { kind: { case: "stringValue", value: "chat-123" } },
    });
    expect(statusConditions(filter)).toHaveLength(2);
  });

  test("reports an unknown name as SANDBOX_NOT_FOUND", async () => {
    const { deps } = setup({ listSandboxes: { sandboxes: [], nextPageToken: "" } });

    await expect(getSandboxWith(deps, { name: "missing" })).rejects.toMatchObject({
      code: "SANDBOX_NOT_FOUND",
    });
  });

  test("takes an ID-shaped name as a name", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [], nextPageToken: "" } });

    await expect(getSandboxWith(deps, { name: sandboxId })).rejects.toMatchObject({
      code: "SANDBOX_NOT_FOUND",
    });
    const filter = client.listSandboxes.mock.calls[0]![0].filter as Filter;
    expect(filter.and[0]!.condition).toMatchObject({
      field: "name",
      value: { kind: { case: "stringValue", value: sandboxId } },
    });
  });

  test("rejects an empty name without looking it up, as it would match ephemeral sandboxes", async () => {
    const { client, deps } = setup({ listSandboxes: { sandboxes: [kept], nextPageToken: "" } });

    await expect(getSandboxWith(deps, { name: "" })).rejects.toMatchObject({
      code: "SANDBOX_REFERENCE_INVALID",
    });
    expect(client.listSandboxes).not.toHaveBeenCalled();
  });

  test("rejects a call that gives both an ID and a name", async () => {
    const { deps } = setup({ getSandbox: { sandbox: kept } });

    await expect(
      getSandboxWith(deps, { sandboxId, name: "chat-123" } as unknown as { sandboxId: string }),
    ).rejects.toMatchObject({ code: "SANDBOX_REFERENCE_INVALID" });
  });

  test("reports an unknown ID as SANDBOX_NOT_FOUND", async () => {
    const { deps } = setup({
      getSandbox: () => {
        throw new ConnectError("sandbox not found", Code.NotFound);
      },
    });

    await expect(getSandboxWith(deps, { sandboxId })).rejects.toMatchObject({
      code: "SANDBOX_NOT_FOUND",
    });
  });
});

describe("sandbox destroy", () => {
  test("destroys the sandbox a name resolves to, with --yes", async () => {
    const { client, deps } = setup({
      listSandboxes: { sandboxes: [kept], nextPageToken: "" },
      destroySandbox: {},
    });
    using _stdout = captureStdout();
    vi.spyOn(logger, "success").mockImplementation(() => undefined);

    const result = await runCommand(destroyCommand, ["--name", "chat-123", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(client.destroySandbox).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId, sandboxId }),
    );
  });

  test("destroys nothing when the confirmation is declined", async () => {
    const { client, deps } = setup({ getSandbox: { sandbox: kept }, destroySandbox: {} });
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(destroyCommand, [sandboxId], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "SANDBOX_DESTROY_CANCELLED" });
    expect(client.destroySandbox).not.toHaveBeenCalled();
  });

  test.each([
    ["both an ID and --name", [sandboxId, "--name", "chat-123", "--yes"]],
    ["neither an ID nor --name", ["--yes"]],
    ["an empty --name", ["--name", "", "--yes"]],
    ["an empty ID", ["", "--yes"]],
  ])("rejects a command line with %s", async (_, argv) => {
    const { client, deps } = setup({
      getSandbox: { sandbox: kept },
      listSandboxes: { sandboxes: [kept], nextPageToken: "" },
      destroySandbox: {},
    });

    const result = await runCommand(destroyCommand, argv, { deps });

    expect(result.success).toBe(false);
    expect(client.destroySandbox).not.toHaveBeenCalled();
  });
});

describe("sandbox executions", () => {
  const execution = create(SandboxExecutionSchema, {
    id: "exec-1",
    sandboxId,
    status: SandboxExecution_Status.FAILED,
    exitCode: 3,
  });

  test("lists the executions of the resolved sandbox", async () => {
    const { client, deps } = setup({
      listSandboxes: { sandboxes: [kept], nextPageToken: "" },
      listSandboxExecutions: { executions: [execution], nextPageToken: "" },
    });

    const listed = await listSandboxExecutionsWith(deps, { name: "chat-123", status: "failed" });

    expect(listed).toEqual([
      expect.objectContaining({ id: "exec-1", status: "FAILED", exitCode: 3 }),
    ]);
    const [req] = client.listSandboxExecutions.mock.calls[0]!;
    expect(req.sandboxId).toBe(sandboxId);
    expect(statusConditions(req.filter as Filter)).toEqual([
      [Condition_Operator.EQ, SandboxExecution_Status.FAILED],
    ]);
  });

  test.each([
    ["an unknown", "sleeping"],
    ["an empty", ""],
  ])("reports %s status before looking up the sandbox", async (_, status) => {
    const { client, deps } = setup({
      listSandboxes: { sandboxes: [], nextPageToken: "" },
      listSandboxExecutions: { executions: [], nextPageToken: "" },
    });

    await expect(
      listSandboxExecutionsWith(deps, { name: "missing", status }),
    ).rejects.toMatchObject({
      code: "SANDBOX_STATUS_INVALID",
    });
    expect(client.listSandboxes).not.toHaveBeenCalled();
    expect(client.listSandboxExecutions).not.toHaveBeenCalled();
  });

  test("gets an execution by its ID alone", async () => {
    const { client, deps } = setup({ getSandboxExecution: { execution } });

    await expect(getSandboxExecutionWith(deps, { executionId: "exec-1" })).resolves.toMatchObject({
      id: "exec-1",
      sandboxId,
    });
    expect(client.getSandboxExecution).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId, executionId: "exec-1" }),
    );
  });

  test("reports an unknown execution as SANDBOX_EXECUTION_NOT_FOUND", async () => {
    const { deps } = setup({
      getSandboxExecution: () => {
        throw new ConnectError("execution not found", Code.NotFound);
      },
    });

    await expect(getSandboxExecutionWith(deps, { executionId: "exec-9" })).rejects.toMatchObject({
      code: "SANDBOX_EXECUTION_NOT_FOUND",
    });
  });

  test.each([
    ["no sandbox in list mode", []],
    [
      "both --sandbox-id and --sandbox-name",
      ["--sandbox-id", sandboxId, "--sandbox-name", "chat-123"],
    ],
    ["a sandbox with an execution ID", ["exec-1", "--sandbox-name", "chat-123"]],
    ["an empty --sandbox-name", ["--sandbox-name", ""]],
    ["an empty execution ID", [""]],
  ])("rejects a command line with %s", async (_, argv) => {
    const { client, deps } = setup({
      listSandboxExecutions: { executions: [], nextPageToken: "" },
      getSandboxExecution: { execution },
    });

    const result = await runCommand(executionsCommand, argv, { deps });

    expect(result.success).toBe(false);
    expect(client.listSandboxExecutions).not.toHaveBeenCalled();
    expect(client.getSandboxExecution).not.toHaveBeenCalled();
  });
});
