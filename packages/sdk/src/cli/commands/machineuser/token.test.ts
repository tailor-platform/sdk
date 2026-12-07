import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile, type LoadedConfig } from "#/cli/config/config-loader";
import { fetchMachineUserToken, initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken, loadMachineUserName, loadWorkspaceId } from "#/cli/platform/context";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { getMachineUserToken, tokenCommand } from "./token";

vi.mock("#/cli/platform/context", () => ({
  loadAccessToken: vi.fn(),
  loadWorkspaceId: vi.fn(),
  loadMachineUserName: vi.fn(),
}));

vi.mock("#/cli/platform/client", () => ({
  initOperatorClient: vi.fn(),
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

  aroundEach(async (runTest) => {
    vi.mocked(loadAccessToken).mockResolvedValue("mock-token");
    vi.mocked(loadWorkspaceId).mockResolvedValue("workspace-1");
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { name: "my-app" } as LoadedConfig,
      plugins: [],
    });

    client = createClient();
    vi.mocked(initOperatorClient).mockResolvedValue(client);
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

    await getMachineUserToken({ name: "flag-bot" });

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

    const token = await getMachineUserToken({});

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "profile-bot" }),
    );
    expect(token.accessToken).toBe("machine-token");
  });

  test("throws when no machine user source is available", async () => {
    vi.mocked(loadMachineUserName).mockResolvedValue(undefined);

    await expect(getMachineUserToken({})).rejects.toThrow("Machine user is required");
    expect(vi.mocked(initOperatorClient)).not.toHaveBeenCalled();
  });

  test("treats a positional name as an option source when it matches the env fallback", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "manager-bot");
    vi.mocked(loadMachineUserName).mockResolvedValue("manager-bot");
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await runCommand(tokenCommand, ["manager-bot"]);

    expect(loadMachineUserName).toHaveBeenCalledWith({
      machineUser: "manager-bot",
      machineUserSource: "option",
      profile: undefined,
    });
  });
});
