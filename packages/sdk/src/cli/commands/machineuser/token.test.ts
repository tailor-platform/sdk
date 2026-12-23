import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile, type LoadedConfig } from "#/cli/config/config-loader";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { machineUserTokenRoute, platformHttpForTest } from "#/cli/test-helpers/platform-http";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { getMachineUserTokenWith, tokenCommand } from "./token";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

function createClient() {
  return mockOperatorClient({
    getApplication: {
      application: { authNamespace: "auth-ns", url: "https://app.example.com" },
    },
    getAuthMachineUser: {
      machineUser: { clientId: "client-id", clientSecret: "client-secret" },
    },
  });
}

describe("getMachineUserToken", () => {
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    platformHttpForTest(machineUserTokenRoute("machine-token"));
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { name: "my-app" } as LoadedConfig,
      plugins: [],
    });

    client = createClient();
    deps = fakeCliDeps({ client });

    await runTest();

    vi.unstubAllEnvs();
  });

  test("forwards the name option to machine user resolution", async () => {
    await getMachineUserTokenWith(deps, { name: "flag-bot" });

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "flag-bot" }),
    );
  });

  test("uses machine user from profile default when name is absent", async () => {
    platformLoginForTest({
      profiles: { dev: { workspaceId: testWorkspaceId, machineUser: "profile-bot" } },
    });

    const token = await getMachineUserTokenWith(deps, { profile: "dev" });

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "profile-bot" }),
    );
    expect(token.accessToken).toBe("machine-token");
  });

  test("throws the documented code when the Platform does not find the machine user", async () => {
    client.getAuthMachineUser.mockRejectedValue(
      new ConnectError("machine user not found", Code.NotFound),
    );

    await expect(getMachineUserTokenWith(deps, { name: "missing-bot" })).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      message: "Machine user missing-bot not found.",
      context: { authNamespace: "auth-ns", machineUser: "missing-bot" },
    });
  });

  test("throws when no machine user source is available", async () => {
    await expect(getMachineUserTokenWith(deps, {})).rejects.toMatchObject({
      message: "Machine user is required.",
      suggestion:
        "Provide `name` / the NAME argument, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
      command: "machineuser token",
    });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("treats a positional name as an option source when it matches the env fallback", async () => {
    platformLoginForTest({
      profiles: {
        dev: {
          workspaceId: testWorkspaceId,
          machineUser: "pinned-bot",
          machineUserOverride: "deny",
        },
      },
    });
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "manager-bot");

    const result = await runCommand(tokenCommand, ["manager-bot", "--profile", "dev"], { deps });

    expect(result.error).toMatchObject({
      code: "PROFILE_MACHINE_USER_OVERRIDE_DENIED",
      details: 'This profile fixes the machine user to "pinned-bot" for application-data commands.',
    });
  });
});
