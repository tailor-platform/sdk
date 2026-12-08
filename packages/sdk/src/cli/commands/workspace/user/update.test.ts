import { runCommand } from "@politty/zod";
import { WorkspacePlatformUserRole } from "@tailor-platform/tailor-proto/workspace_resource_pb";
import { describe, expect, test, vi } from "vitest";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { updateCommand } from "./update";

vi.mock("#/cli/platform/operator-context", () => ({
  loadOperatorWorkspaceContext: vi.fn(),
}));

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

describe("workspace user update", () => {
  test("sends the role and prints the user, role, and workspace under JSON output", async () => {
    const client = mockOperatorClient({ updateWorkspacePlatformUser: {} });
    vi.mocked(loadOperatorWorkspaceContext).mockResolvedValue({
      client,
      workspaceId: "workspace-1",
    });
    using _json = jsonMode();
    using _logger = silenceLogger("success");
    using stdout = captureStdout();

    const result = await runCommand(updateCommand, [
      "--email",
      "user@example.com",
      "--role",
      "editor",
    ]);

    expect(result.success).toBe(true);
    expect(client.updateWorkspacePlatformUser).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      email: "user@example.com",
      role: WorkspacePlatformUserRole.EDITOR,
    });
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: "workspace-1",
      email: "user@example.com",
      role: "editor",
    });
  });
});
