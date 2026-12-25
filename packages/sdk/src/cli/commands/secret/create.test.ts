import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { releaseVaultOwnership } from "./check-vault-managed";
import { createSecretCommand } from "./create";

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    confirm: vi.fn(),
  },
}));

vi.mock("./check-vault-managed", () => ({
  checkVaultManaged: vi.fn().mockResolvedValue({ isManaged: true }),
  releaseVaultOwnership: vi.fn(),
}));

function mockContextClient() {
  const client = mockOperatorClient({ ...deployLockRpcs(), createSecretManagerSecret: {} });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  const deps = fakeCliDeps({ client });
  return { client, deps };
}

describe("secret create command", () => {
  test("fails without creating when releasing a managed vault is declined", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(
      createSecretCommand,
      ["--vault-name", "api-keys", "--name", "stripe", "--value", "sk_live"],
      { deps },
    );

    expect(prompt.confirm).toHaveBeenCalledWith({
      message: "Do you want to proceed?",
      default: false,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "SECRET_CREATION_CANCELLED",
      message: "Secret creation cancelled. The vault is still managed by the config.",
    });
    expect(client.createSecretManagerSecret).not.toHaveBeenCalled();
    expect(releaseVaultOwnership).not.toHaveBeenCalled();
  });

  test("creates and releases the vault when the confirmation is accepted", async () => {
    const { client, deps } = mockContextClient();
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    const result = await runCommand(
      createSecretCommand,
      ["--vault-name", "api-keys", "--name", "stripe", "--value", "sk_live"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.createSecretManagerSecret).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      secretmanagerVaultName: "api-keys",
      secretmanagerSecretName: "stripe",
      secretmanagerSecretValue: "sk_live",
    });
    expect(releaseVaultOwnership).toHaveBeenCalledTimes(1);
  });

  test("skips the confirmation with --yes and prints the secret and vault under JSON output", async () => {
    const { deps } = mockContextClient();
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(
      createSecretCommand,
      ["--vault-name", "api-keys", "--name", "stripe", "--value", "sk_live", "--yes"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      vaultName: "api-keys",
      name: "stripe",
      vaultOwnershipReleased: true,
    });
    expect(stdout.output).not.toContain("sk_live");
  });
});
