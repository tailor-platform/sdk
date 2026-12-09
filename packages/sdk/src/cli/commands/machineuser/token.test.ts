import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile, type LoadedConfig } from "#/cli/config/config-loader";
import { fetchMachineUserToken } from "#/cli/platform/client";
import { loadMachineUserName } from "#/cli/platform/context";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { getMachineUserTokenWith, tokenCommand } from "./token";

vi.mock("#/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal()),
  loadMachineUserName: vi.fn(),
}));

vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal()),
  fetchMachineUserToken: vi.fn(),
}));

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
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { name: "my-app" } as LoadedConfig,
      plugins: [],
    });

    client = createClient();
    deps = fakeCliDeps({ client });
    vi.mocked(fetchMachineUserToken).mockResolvedValue({
      token_type: "Bearer",
      access_token: "machine-token",
      expires_in: 3600,
    });

    await runTest();

    vi.unstubAllEnvs();
  });

  test("forwards the name option to machine user resolution", async () => {
    vi.mocked(loadMachineUserName).mockResolvedValue("flag-bot");

    await getMachineUserTokenWith(deps, { name: "flag-bot" });

    expect(loadMachineUserName).toHaveBeenCalledWith({
      machineUser: "flag-bot",
      machineUserSource: undefined,
      profile: undefined,
    });
    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "flag-bot" }),
    );
  });

  test("uses machine user from profile default when name is absent", async () => {
    vi.mocked(loadMachineUserName).mockResolvedValue("profile-bot");

    const token = await getMachineUserTokenWith(deps, {});

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "profile-bot" }),
    );
    expect(token.accessToken).toBe("machine-token");
  });

  test("throws when no machine user source is available", async () => {
    vi.mocked(loadMachineUserName).mockResolvedValue(undefined);

    await expect(getMachineUserTokenWith(deps, {})).rejects.toThrow("Machine user is required");
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("treats a positional name as an option source when it matches the env fallback", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "manager-bot");
    vi.mocked(loadMachineUserName).mockResolvedValue("manager-bot");
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await runCommand(tokenCommand, ["manager-bot"], { deps });

    expect(loadMachineUserName).toHaveBeenCalledWith({
      machineUser: "manager-bot",
      machineUserSource: "option",
      profile: undefined,
    });
  });
});
