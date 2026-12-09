import { runCommand } from "@politty/zod";
import { WorkspacePlatformUserRole } from "@tailor-platform/tailor-proto/workspace_resource_pb";
import { describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { inviteCommand } from "./invite";

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

describe("workspace user invite", () => {
  test("sends the role and prints the user, role, and workspace under JSON output", async () => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    const client = mockOperatorClient({ inviteWorkspacePlatformUser: {} });
    const deps = fakeCliDeps({ client });
    using _json = jsonMode();
    using _logger = silenceLogger("success");
    using stdout = captureStdout();

    const result = await runCommand(
      inviteCommand,
      ["--email", "user@example.com", "--role", "editor"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.inviteWorkspacePlatformUser).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      email: "user@example.com",
      role: WorkspacePlatformUserRole.EDITOR,
    });
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      email: "user@example.com",
      role: "editor",
    });
  });
});
