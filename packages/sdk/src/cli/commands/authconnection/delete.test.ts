import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { deleteAuthConnectionCommand } from "./delete";

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    text: vi.fn(),
  },
}));

function mockContextClient() {
  const client = mockOperatorClient({ ...deployLockRpcs(), deleteAuthConnection: {} });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  const deps = fakeCliDeps({ client });
  return { client, deps };
}

describe("authconnection delete command", () => {
  test("fails without deleting when the entered name does not match", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("other");

    const result = await runCommand(deleteAuthConnectionCommand, ["--name", "google"], { deps });

    expect(prompt.text).toHaveBeenCalledWith({
      message: 'Enter the connection name to confirm deletion ("google"):',
      suggestion: SKIP_CONFIRMATION_SUGGESTION,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "AUTH_CONNECTION_DELETION_CANCELLED" });
    expect(client.deleteAuthConnection).not.toHaveBeenCalled();
  });

  test("deletes when the entered name matches", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("google");

    const result = await runCommand(deleteAuthConnectionCommand, ["--name", "google"], { deps });

    expect(result.success).toBe(true);
    expect(client.deleteAuthConnection).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      connectionName: "google",
    });
  });

  test("prints the deleted connection under JSON output", async () => {
    const { deps } = mockContextClient();
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(deleteAuthConnectionCommand, ["--name", "google", "--yes"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      name: "google",
    });
  });
});
