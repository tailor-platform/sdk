import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { removeCommand } from "./remove";

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    text: vi.fn(),
  },
}));

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

function mockContextClient() {
  platformLoginForTest({ workspaceId: testWorkspaceId });
  const client = mockOperatorClient({ removeWorkspacePlatformUser: {} });
  const deps = fakeCliDeps({ client });
  return { client, deps };
}

describe("workspace user remove command", () => {
  test("fails without removing the user when the confirmation is not yes", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("no");

    const result = await runCommand(removeCommand, ["--email", "user@example.com"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "WORKSPACE_USER_REMOVAL_CANCELLED" });
    expect(prompt.text).toHaveBeenCalledWith(
      expect.objectContaining({ suggestion: SKIP_CONFIRMATION_SUGGESTION }),
    );
    expect(client.removeWorkspacePlatformUser).not.toHaveBeenCalled();
  });

  test("removes the user when the confirmation is yes", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("yes");

    const result = await runCommand(removeCommand, ["--email", "user@example.com"], { deps });

    expect(result.success).toBe(true);
    expect(client.removeWorkspacePlatformUser).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      email: "user@example.com",
    });
  });

  test("prints the removed user under JSON output", async () => {
    const { deps } = mockContextClient();
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(removeCommand, ["--email", "user@example.com", "--yes"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      email: "user@example.com",
    });
  });
});
