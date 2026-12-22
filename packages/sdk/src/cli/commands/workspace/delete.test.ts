import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { readPlatformConfig } from "#/cli/platform/context";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { type PlatformLoginOptions, platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { deleteCommand, deleteWorkspaceWith } from "./delete";
import type * as LoggerModule from "#/cli/ui/logger";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    text: vi.fn(),
  },
}));

const workspaceId = "12345678-1234-4abc-8def-123456789012";
const otherWorkspaceId = "87654321-4321-4cba-8fed-210987654321";

function stubClient(profiles: PlatformLoginOptions["profiles"] = {}) {
  platformLoginForTest({ profiles });
  const client = mockOperatorClient({
    getWorkspace: {
      workspace: {
        id: workspaceId,
        name: "sample-space",
        organizationId: "organization-1",
        folderId: "folder-1",
      },
    },
    getOrganizationFolder: {
      folder: {
        name: "dev",
      },
    },
    deleteWorkspace: {},
  });
  return { client, deps: fakeCliDeps({ client }) };
}

describe("workspace delete command", () => {
  test("accepts the bare workspace name when the prompt shows the folder-qualified name", async () => {
    const { client, deps } = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("sample-space");

    await runCommand(deleteCommand, ["--workspace-id", workspaceId], { deps });

    expect(prompt.text).toHaveBeenCalledWith({
      message: "Enter the workspace name to confirm deletion (dev/sample-space):",
      suggestion: SKIP_CONFIRMATION_SUGGESTION,
    });
    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId });
    expect(logger.success).toHaveBeenCalledWith(
      'Workspace "dev/sample-space" deleted successfully.',
    );
  });

  test("accepts the folder-qualified workspace name", async () => {
    const { client, deps } = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("dev/sample-space");

    await runCommand(deleteCommand, ["--workspace-id", workspaceId], { deps });

    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId });
  });

  test("fails without deleting when the entered name does not match", async () => {
    const { client, deps } = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("other-space");

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "WORKSPACE_DELETION_CANCELLED" });
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("reports not found when the workspace lookup returns NotFound", async () => {
    const { client, deps } = stubClient();
    client.getWorkspace.mockRejectedValue(new ConnectError("missing", Code.NotFound));

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId], { deps });

    expect(result.error?.message).toBe(`Workspace "${workspaceId}" not found.`);
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("propagates lookup failures other than NotFound", async () => {
    const { client, deps } = stubClient();
    const failure = new ConnectError("backend unavailable", Code.Unavailable);
    client.getWorkspace.mockRejectedValue(failure);

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId], { deps });

    expect(result.error).toBe(failure);
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("removes the local profile when the delete call fails", async () => {
    const { client, deps } = stubClient({
      stale: { workspaceId },
      live: { workspaceId: otherWorkspaceId },
    });
    vi.mocked(prompt.text).mockResolvedValue("sample-space");
    client.deleteWorkspace.mockRejectedValue(new Error("transport timeout"));

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId], { deps });

    expect(result.success).toBe(false);
    expect((await readPlatformConfig()).profiles).toEqual({
      live: expect.objectContaining({ workspace_id: otherWorkspaceId }),
    });
  });

  test("prints the deleted workspace and its removed profiles under JSON output", async () => {
    const { deps } = stubClient({
      dev: { workspaceId },
      other: { workspaceId: otherWorkspaceId },
    });
    using _json = jsonMode();

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId, "--yes"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(logger.out).toHaveBeenCalledWith({
      changed: true,
      workspaceId,
      name: "sample-space",
      removedProfiles: ["dev"],
    });
  });

  test("returns the deleted workspace from the programmatic API", async () => {
    const { client, deps } = stubClient();

    const result = await deleteWorkspaceWith(deps, { workspaceId });

    expect(result).toEqual({ changed: true, workspaceId });
    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId });
  });
});

describe("deleteWorkspace options", () => {
  test("rejects a workspaceId that is not a UUID, naming the option beside its flag", async () => {
    const deps = fakeCliDeps();

    await expect(deleteWorkspaceWith(deps, { workspaceId: "not-a-uuid" })).rejects.toMatchObject({
      code: "OPTIONS_INVALID",
      message: "`workspaceId` / `--workspace-id` must be a valid UUID",
    });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });
});
