import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { initOperatorClient } from "#/cli/platform/client";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { prompt } from "#/cli/ui/prompt";
import { deleteCommand, deleteWorkspace } from "./delete";
import type * as LoggerModule from "#/cli/ui/logger";

vi.mock("#/cli/platform/client", () => ({
  initOperatorClient: vi.fn(),
}));

vi.mock("#/cli/platform/context", () => ({
  loadAccessToken: vi.fn().mockResolvedValue("mock-token"),
  readPlatformConfig: vi.fn().mockResolvedValue({ profiles: {} }),
  writePlatformConfig: vi.fn(),
}));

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

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

const workspaceId = "12345678-1234-4abc-8def-123456789012";

function stubClient() {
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
  vi.mocked(initOperatorClient).mockResolvedValue(client);
  return client;
}

describe("workspace delete command", () => {
  test("accepts the bare workspace name when the prompt shows the folder-qualified name", async () => {
    const client = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("sample-space");

    await runCommand(deleteCommand, ["--workspace-id", workspaceId]);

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
    const client = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("dev/sample-space");

    await runCommand(deleteCommand, ["--workspace-id", workspaceId]);

    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId });
  });

  test("fails without deleting when the entered name does not match", async () => {
    const client = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("other-space");

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "WORKSPACE_DELETION_CANCELLED" });
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("reports not found when the workspace lookup returns NotFound", async () => {
    const client = stubClient();
    client.getWorkspace.mockRejectedValue(new ConnectError("missing", Code.NotFound));

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId]);

    expect(result.error?.message).toBe(`Workspace "${workspaceId}" not found.`);
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("propagates lookup failures other than NotFound", async () => {
    const client = stubClient();
    const failure = new ConnectError("backend unavailable", Code.Unavailable);
    client.getWorkspace.mockRejectedValue(failure);

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId]);

    expect(result.error).toBe(failure);
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("removes the local profile when the delete call fails", async () => {
    const client = stubClient();
    vi.mocked(prompt.text).mockResolvedValue("sample-space");
    client.deleteWorkspace.mockRejectedValue(new Error("transport timeout"));
    vi.mocked(readPlatformConfig).mockResolvedValue({
      profiles: {
        stale: { workspace_id: workspaceId },
        live: { workspace_id: "id-other" },
      },
    } as unknown as Awaited<ReturnType<typeof readPlatformConfig>>);

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId]);

    expect(result.success).toBe(false);
    expect(writePlatformConfig).toHaveBeenCalledWith({
      profiles: { live: { workspace_id: "id-other" } },
    });
  });

  test("prints the deleted workspace and its removed profiles under JSON output", async () => {
    stubClient();
    vi.mocked(readPlatformConfig).mockResolvedValue({
      profiles: { dev: { workspace_id: workspaceId }, other: { workspace_id: "other" } },
    } as unknown as Awaited<ReturnType<typeof readPlatformConfig>>);
    using _json = jsonMode();

    const result = await runCommand(deleteCommand, ["--workspace-id", workspaceId, "--yes"]);

    expect(result.success).toBe(true);
    expect(logger.out).toHaveBeenCalledWith({
      changed: true,
      workspaceId,
      name: "sample-space",
      removedProfiles: ["dev"],
    });
  });

  test("returns the deleted workspace from the programmatic API", async () => {
    const client = stubClient();

    const result = await deleteWorkspace({ workspaceId });

    expect(result).toEqual({ changed: true, workspaceId });
    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId });
  });
});
