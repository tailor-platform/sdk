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
import { deleteCommand } from "./delete";

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    text: vi.fn(),
  },
}));

vi.mock("../check-vault-managed", () => ({
  checkVaultManaged: vi.fn().mockResolvedValue({ isManaged: false }),
  releaseVaultOwnership: vi.fn(),
}));

function mockContextClient() {
  const client = mockOperatorClient({ ...deployLockRpcs(), deleteSecretManagerVault: {} });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  const deps = fakeCliDeps({ client });
  return { client, deps };
}

describe("secret vault delete command", () => {
  test("fails without deleting when the entered name does not match", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("other");

    const result = await runCommand(deleteCommand, ["--name", "api-keys"], { deps });

    expect(prompt.text).toHaveBeenCalledWith({
      message: 'Enter the vault name to confirm deletion ("api-keys"):',
      suggestion: SKIP_CONFIRMATION_SUGGESTION,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "VAULT_DELETION_CANCELLED" });
    expect(client.deleteSecretManagerVault).not.toHaveBeenCalled();
  });

  test("deletes when the entered name matches", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("api-keys");

    const result = await runCommand(deleteCommand, ["--name", "api-keys"], { deps });

    expect(result.success).toBe(true);
    expect(client.deleteSecretManagerVault).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      secretmanagerVaultName: "api-keys",
    });
  });

  test("prints the deleted vault under JSON output", async () => {
    const { deps } = mockContextClient();
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(deleteCommand, ["--name", "api-keys", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      name: "api-keys",
      managed: false,
    });
  });
});
