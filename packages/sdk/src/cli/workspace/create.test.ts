import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { createCommand } from "#/cli/commands/workspace/create";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { isCLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { resetKeyringState } from "#/cli/platform/token-store";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient, type OperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import { platformHttpForTest, platformOAuth2Paths } from "#/cli/test-helpers/platform-http";
import { runCliCommand } from "#/cli/test-helpers/run-cli-command";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { createWorkspaceWith } from "./create";
import { encodeExpiresAt, expiresAtLabelKey } from "./expiry";

const validUUID = "12345678-1234-4abc-8def-123456789012";

let deps: FakeCliDeps;

function seedConfig() {
  writePlatformConfig({
    version: 3,
    min_sdk_version: "2.0.0",
    users: {
      "u@example.com": {
        storage: "file",
        token_expires_at: "2099-12-31T00:00:00Z",
        access_token: "mock-token",
        refresh_token: undefined,
      },
    },
    profiles: {},
    current_user: "u@example.com",
  });
}

/** A platform creation time far from the local clock, so an expiry anchored to it is unmistakable. */
const platformCreateTime = { seconds: 1_700_000_000n, nanos: 0 };
const platformCreatedAtMs = 1_700_000_000_000;
/** The same creation time half a second later, which a recorded expiry drops. */
const subSecondCreateTime = { seconds: 1_700_000_000n, nanos: 500_000_000 };

function stubClient(
  overrides: Partial<
    OperatorClientMocks<"setMetadata"> & { createTime: typeof platformCreateTime }
  > = {},
) {
  const client = mockOperatorClient({
    listAvailableWorkspaceRegions: { regions: ["us-west"] },
    createWorkspace: {
      workspace: {
        id: validUUID,
        name: "test-ws",
        region: "us-west",
        organizationId: "organization-1",
        folderId: "folder-1",
        createTime: overrides.createTime ?? platformCreateTime,
      },
    },
    getOrganizationFolder: { folder: { name: "dev" } },
    getMetadata: { metadata: { labels: {} } },
    setMetadata: overrides.setMetadata ?? {},
  });
  deps.initOperatorClient.mockResolvedValue(client);
  return client;
}

function createWorkspaceReceivedFolderId(client: ReturnType<typeof stubClient>): boolean {
  const request = vi.mocked(client.createWorkspace).mock.lastCall?.[0];
  return request !== undefined && Object.hasOwn(request, "folderId");
}

aroundEach(async (runTest) => {
  tempPlatformConfigDirForTest();
  deps = fakeCliDeps();
  await runTest();
});

describe("workspace create", () => {
  aroundEach(async (runTest) => {
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "mock-token");
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", validUUID);
    seedConfig();
    stubClient();
    await runTest();
    vi.unstubAllEnvs();
  });

  async function runCreate(...extraArgs: string[]) {
    using _logger = silenceLogger("out", "success", "warn");
    await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west", ...extraArgs], {
      deps,
    });
    return readPlatformConfig();
  }

  test("persists readonly: true when --permission read is combined with --profile-name", async () => {
    const config = await runCreate(
      "--profile-name",
      "bootstrap",
      "--profile-user",
      "u@example.com",
      "--permission",
      "read",
    );
    expect(config.profiles.bootstrap?.readonly).toBe(true);
  });

  test("requires an organization when neither an option nor a user default gives one", async () => {
    using _logger = silenceLogger("out", "success", "warn", "error");
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", undefined);
    const client = stubClient();

    const result = await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west"], {
      deps,
    });

    expect(result).toMatchObject({
      success: false,
      error: { code: "WORKSPACE_ORGANIZATION_REQUIRED" },
    });
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test("requires an organization for programmatic createWorkspace(), naming the option and its flag, before contacting the Platform", async () => {
    await expect(
      createWorkspaceWith(deps, { name: "test-ws", region: "us-west" }),
    ).rejects.toMatchObject({
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
      suggestion:
        "Pass `organizationId` / `--organization-id` (the CLI also reads TAILOR_PLATFORM_ORGANIZATION_ID).",
    });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("validates programmatic options before initializing a client", async () => {
    await expect(createWorkspaceWith(deps, { name: "x", region: "us-west" })).rejects.toThrow(
      "Name must be at least 3 characters",
    );
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("rejects an invalid --name while parsing options, before running the command", async () => {
    using _logger = silenceLogger("out", "success", "warn", "error");
    const result = await runCommand(
      createCommand,
      ["--name", "My_Workspace", "--region", "us-west"],
      { deps },
    );

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "Name can only contain lowercase letters, numbers, and hyphens",
    );
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("reports a too-short --name without contacting the Platform", async () => {
    using _logger = silenceLogger("out", "success", "warn", "error");
    const result = await runCommand(createCommand, ["--name", "ab", "--region", "us-west"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Name must be at least 3 characters");
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("accepts a valid --name through the CLI", async () => {
    using _logger = silenceLogger("out", "success", "warn");
    const result = await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(deps.initOperatorClient).toHaveBeenCalledWith("mock-token", undefined);
  });

  test("returns the warnings it reported in the result and the JSON output", async () => {
    const client = stubClient();
    const warning = {
      type: "envValueLooksLikeCredential",
      message: "env.TOKEN looks like a randomly generated credential.",
      context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
    } as const;
    const createWarning = async () => {
      reportWarning(warning);
      return {
        workspace: {
          id: validUUID,
          name: "test-ws",
          region: "us-west",
          organizationId: "organization-1",
        },
      };
    };
    client.createWorkspace
      .mockImplementationOnce(createWarning)
      .mockImplementationOnce(createWarning);
    using _logger = silenceLogger("warn", "success");
    using _json = jsonMode();
    using out = vi.spyOn(logger, "out").mockImplementation(() => {});

    const result = await createWorkspaceWith(deps, {
      name: "test-ws",
      region: "us-west",
      organizationId: validUUID,
    });
    await runCliCommand(createCommand, ["--name", "test-ws", "--region", "us-west", "--json"], {
      deps,
    });

    expect(result.warnings).toEqual([warning]);
    expect(out).toHaveBeenCalledWith(expect.objectContaining({ warnings: [warning] }));
  });

  test("rejects an explicitly empty profile instead of falling back", async () => {
    await expect(
      createWorkspaceWith(deps, { name: "test-ws", region: "us-west", profile: "" }),
    ).rejects.toThrow("Profile must not be empty");
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("omits the readonly key when --profile-name is given without --permission read", async () => {
    const config = await runCreate(
      "--profile-name",
      "bootstrap",
      "--profile-user",
      "u@example.com",
    );
    expect(config.profiles.bootstrap).toBeDefined();
    expect(config.profiles.bootstrap?.readonly).toBeUndefined();
  });

  test("creates a profile for a user whose token is scoped to TAILOR_PLATFORM_URL", async () => {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", "dev-client");
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", "https://console.dev.tailor.tech");
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "https://api.dev.tailor.tech|u@example.com": {
          storage: "file",
          token_expires_at: "2099-12-31T00:00:00Z",
          access_token: "custom-token",
        },
      },
      profiles: {},
      current_user: "u@example.com",
    });
    using _logger = silenceLogger("out", "success", "warn");

    await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--profile-name", "bootstrap"],
      { deps },
    );

    expect(deps.initOperatorClient).toHaveBeenCalledWith("custom-token", undefined);
    const config = await readPlatformConfig();
    expect(config.profiles.bootstrap).toMatchObject({
      user: "u@example.com",
      workspace_id: validUUID,
      platform_url: "https://api.dev.tailor.tech",
      oauth2_client_id: "dev-client",
      console_url: "https://console.dev.tailor.tech",
    });
  });

  test("creates a profile when the active profile selects a custom platform", async () => {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "dev");
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "https://api.dev.tailor.tech|u@example.com": {
          storage: "file",
          token_expires_at: "2099-12-31T00:00:00Z",
          access_token: "custom-token",
        },
      },
      profiles: {
        dev: {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    using _logger = silenceLogger("out", "success", "warn");

    await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--profile-name", "bootstrap"],
      { deps },
    );

    expect(deps.initOperatorClient).toHaveBeenCalledWith("custom-token", {
      platformUrl: "https://api.dev.tailor.tech",
    });
    const config = await readPlatformConfig();
    expect(config.profiles.bootstrap).toMatchObject({
      user: "u@example.com",
      workspace_id: validUUID,
      platform_url: "https://api.dev.tailor.tech",
    });
  });

  test("persists the explicit console URL, not the one inferred from platform_url, when the active profile also has a platform_url", async () => {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "dev");
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", "https://console.other.tailor.tech");
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "https://api.dev.tailor.tech|u@example.com": {
          storage: "file",
          token_expires_at: "2099-12-31T00:00:00Z",
          access_token: "custom-token",
        },
      },
      profiles: {
        dev: {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    using _logger = silenceLogger("out", "success", "warn");

    await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--profile-name", "bootstrap"],
      { deps },
    );

    const config = await readPlatformConfig();
    expect(config.profiles.bootstrap).toMatchObject({
      platform_url: "https://api.dev.tailor.tech",
      console_url: "https://console.other.tailor.tech",
    });
  });

  describe("a login the command refreshes while it creates the workspace", () => {
    const expiredLogin = {
      storage: "file",
      access_token: "expired-access",
      refresh_token: "legacy-refresh",
      token_expires_at: new Date(Date.now() - 3600 * 1000).toISOString(),
    } as const;

    type Userinfo = { sub: string; email: string };

    function refreshAnswering(userinfo: Userinfo) {
      vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
      platformHttpForTest({
        [`POST ${platformOAuth2Paths.token}`]: () =>
          Response.json({
            token_type: "Bearer",
            access_token: "refreshed-access",
            refresh_token: "refreshed-refresh",
            expires_in: 3600,
          }),
        "GET /auth/platform/userinfo": () => Response.json(userinfo),
      });
    }

    function seedLegacyLogin() {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: { "legacy@example.com": expiredLogin },
        profiles: {},
        current_user: "legacy@example.com",
      });
    }

    test("writes the resolved subject as profile.user when the legacy email key migrates", async () => {
      refreshAnswering({ sub: "platform-user-sub", email: "legacy@example.com" });
      seedLegacyLogin();
      using stdout = captureStdout();
      using _logger = silenceLogger("success", "warn");
      using _json = jsonMode();

      await runCommand(
        createCommand,
        ["--name", "test-ws", "--region", "us-west", "--profile-name", "bootstrap"],
        { deps },
      );

      const config = await readPlatformConfig();
      expect(Object.keys(config.users)).toEqual(["platform-user-sub"]);
      expect(config.profiles.bootstrap?.user).toBe("platform-user-sub");
      expect(JSON.parse(stdout.output)).toMatchObject({ profile: { user: "platform-user-sub" } });
    });

    test.each([
      ["the same email address", "legacy@example.com"],
      ["another email address", "renamed@example.com"],
    ])(
      "follows the login named with --profile-user when the Platform answers %s",
      async (_case, email) => {
        refreshAnswering({ sub: "platform-user-sub", email });
        seedLegacyLogin();

        const config = await runCreate(
          "--profile-name",
          "bootstrap",
          "--profile-user",
          "legacy@example.com",
        );

        expect(config.profiles.bootstrap?.user).toBe("platform-user-sub");
      },
    );

    test("follows the user of the active profile on its Platform", async () => {
      refreshAnswering({ sub: "platform-user-sub", email: "legacy@example.com" });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: { "https://api.dev.tailor.tech|legacy@example.com": expiredLogin },
        profiles: {
          dev: {
            user: "legacy@example.com",
            workspace_id: validUUID,
            platform_url: "https://api.dev.tailor.tech",
          },
        },
        current_user: null,
      });

      const config = await runCreate("--profile-name", "bootstrap", "--profile", "dev");

      expect(config.profiles.bootstrap).toMatchObject({
        user: "platform-user-sub",
        platform_url: "https://api.dev.tailor.tech",
      });
    });

    test("keeps another login named with --profile-user", async () => {
      refreshAnswering({ sub: "platform-user-sub", email: "renamed@example.com" });
      seedLegacyLogin();
      const config = await readPlatformConfig();
      config.users["other-sub"] = {
        storage: "file",
        access_token: "other-token",
        token_expires_at: "2099-12-31T00:00:00Z",
      };
      writePlatformConfig(config);

      const created = await runCreate("--profile-name", "bootstrap", "--profile-user", "other-sub");

      expect(created.profiles.bootstrap?.user).toBe("other-sub");
    });
  });

  test("keeps the user it checked when the current user changes while the workspace is created", async () => {
    const login = {
      storage: "file",
      access_token: "mock-token",
      token_expires_at: "2099-12-31T00:00:00Z",
    } as const;
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: { "sub-a": login, "sub-b": login },
      profiles: {},
      current_user: "sub-a",
    });
    const client = stubClient();
    client.createWorkspace.mockImplementation(async () => {
      const config = await readPlatformConfig();
      config.current_user = "sub-b";
      writePlatformConfig(config);
      return {
        workspace: {
          id: validUUID,
          name: "test-ws",
          region: "us-west",
          organizationId: "organization-1",
          folderId: "folder-1",
          createTime: platformCreateTime,
        },
      };
    });

    const config = await runCreate("--profile-name", "bootstrap");

    expect(config.profiles.bootstrap?.user).toBe("sub-a");
  });

  test.each(["constructor", "toString", "hasOwnProperty"])(
    "creates a profile named %s, which every object inherits",
    async (name) => {
      const config = await runCreate("--profile-name", name, "--profile-user", "u@example.com");

      expect(config.profiles[name]).toEqual({ user: "u@example.com", workspace_id: validUUID });
    },
  );

  test("rejects --profile-name __proto__, which the config cannot hold, before creating a workspace", async () => {
    const client = stubClient();

    const result = await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--profile-name", "__proto__"],
      { deps },
    );

    expect(result).toMatchObject({ success: false, error: { code: "PROFILE_OPTIONS_INVALID" } });
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test("creates no profile when --permission read is passed without --profile-name", async () => {
    // Matches the existing --profile-user behavior: profile-only flags are
    // silently inert when --profile-name is absent. We don't store the flag
    // anywhere because no profile was created to attach it to.
    const config = await runCreate("--permission", "read");
    expect(Object.keys(config.profiles)).toHaveLength(0);
  });
});

describe("workspace create --ttl", () => {
  aroundEach(async (runTest) => {
    vi.clearAllMocks();
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "mock-token");
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", validUUID);
    seedConfig();
    await runTest();
    vi.unstubAllEnvs();
  });

  async function runCreateJson(...extraArgs: string[]) {
    using _json = jsonMode();
    using _logger = silenceLogger("success", "warn", "info", "error");
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
    const result = await runCliCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", ...extraArgs, "--json"],
      { deps },
    );
    return { result, output: outSpy.mock.calls[0]?.[0] };
  }

  test.each(["9999999999999d", "50000000d", "4320000000001s", `${"9".repeat(400)}d`])(
    "rejects an excessive TTL %s before creating a workspace",
    async (ttl) => {
      const client = stubClient();
      const { result } = await runCreateJson("--ttl", ttl);
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain("TTL must be less than 50,000,000 days");
      expect(client.createWorkspace).not.toHaveBeenCalled();
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
    },
  );

  test("validates programmatic TTL before creating a workspace", async () => {
    const client = stubClient();
    await expect(
      createWorkspaceWith(deps, {
        name: "test-ws",
        region: "us-west",
        organizationId: validUUID,
        ttl: "9999999999999d",
      }),
    ).rejects.toThrow("TTL must be less than 50,000,000 days");
    expect(client.createWorkspace).not.toHaveBeenCalled();
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test.each(["0s", "4319999999999s"])("accepts a representable TTL %s", async (ttl) => {
    const client = stubClient();
    const { result, output } = await runCreateJson("--ttl", ttl);
    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledOnce();
    expect(output).toMatchObject({ ttl: { state: "written" } });
  });

  test("reports the recorded expiry in --json output", async () => {
    stubClient({ createTime: subSecondCreateTime });

    const { result, output } = await runCreateJson("--ttl", "24h");

    expect(result.success).toBe(true);
    expect(output).toMatchObject({
      id: validUUID,
      ttl: { state: "written", expiresAt: "2023-11-15T22:13:20.000Z" },
    });
  });

  test("reports an unconfirmed expiry in --json output before failing", async () => {
    stubClient({
      createTime: subSecondCreateTime,
      setMetadata: () => Promise.reject(new Error("permission denied")),
    });

    const { result, output } = await runCreateJson("--ttl", "24h");

    expect(output).toMatchObject({
      id: validUUID,
      ttl: { state: "unconfirmed", requestedExpiresAt: "2023-11-15T22:13:20.000Z" },
    });
    const error = result.success ? undefined : result.error;
    expect(isCLIError(error) && error.code).toBe("WORKSPACE_TTL_WRITE_FAILED");
    expect(isCLIError(error) && error.context).toMatchObject({
      requestedExpiresAt: "2023-11-15T22:13:20.000Z",
    });
  });

  test("returns the recorded expiry from programmatic createWorkspace()", async () => {
    stubClient({ createTime: subSecondCreateTime });

    const workspace = await createWorkspaceWith(deps, {
      name: "test-ws",
      region: "us-west",
      organizationId: validUUID,
      ttl: "24h",
    });

    expect(workspace.ttl).toEqual({
      state: "written",
      expiresAt: new Date("2023-11-15T22:13:20.000Z"),
    });
  });

  test("confirms the expiry when writing it a second time succeeds", async () => {
    const client = stubClient();
    client.setMetadata.mockRejectedValueOnce(new Error("connection reset")).mockResolvedValue({});

    const { result, output } = await runCreateJson("--ttl", "24h");

    expect(result.success).toBe(true);
    expect(output).toMatchObject({ ttl: { state: "written" } });
    expect(client.setMetadata).toHaveBeenCalledTimes(2);
  });

  test("confirms an expiry whose failed write landed without writing it again", async () => {
    const client = stubClient({
      setMetadata: () => Promise.reject(new Error("deadline exceeded")),
    });
    client.getMetadata
      .mockResolvedValueOnce({ metadata: { labels: {} } })
      .mockResolvedValue({ metadata: { labels: { [expiresAtLabelKey]: "s-1700086400" } } });

    const { result, output } = await runCreateJson("--ttl", "24h");

    expect(result.success).toBe(true);
    expect(output).toMatchObject({ ttl: { state: "written" } });
    expect(client.setMetadata).toHaveBeenCalledTimes(1);
  });

  test("reports the expiry alongside the created profile in --json output", async () => {
    stubClient();

    const { output } = await runCreateJson(
      "--ttl",
      "24h",
      "--profile-name",
      "bootstrap",
      "--profile-user",
      "u@example.com",
    );

    expect(output).toMatchObject({
      ttl: { state: "written", expiresAt: "2023-11-15T22:13:20.000Z" },
      profile: { name: "bootstrap", workspaceId: validUUID },
    });
  });

  test("omits ttl from --json output when --ttl is absent", async () => {
    stubClient();

    const { output } = await runCreateJson();

    expect(output).toMatchObject({ id: validUUID });
    expect(output).not.toHaveProperty("ttl");
  });

  test("reports the recorded expiry in a message, keeping ttl out of the human-readable workspace output", async () => {
    stubClient({ createTime: subSecondCreateTime });
    using _logger = silenceLogger("success", "warn");
    using infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});

    await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west", "--ttl", "24h"], {
      deps,
    });

    expect(infoSpy).toHaveBeenCalledWith("Workspace becomes prunable at 2023-11-15T22:13:20.000Z.");
    expect(outSpy.mock.calls[0]?.[0]).toMatchObject({ id: validUUID });
    expect(outSpy.mock.calls[0]?.[0]).not.toHaveProperty("ttl");
  });

  test("records an expiry anchored to the platform's creation time, not the local clock", async () => {
    const client = stubClient();
    using _logger = silenceLogger("out", "success", "warn", "info");

    const result = await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--ttl", "24h"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith({
      trn: `trn:v1:workspace:${validUUID}`,
      labels: { [expiresAtLabelKey]: encodeExpiresAt(new Date(platformCreatedAtMs + 86_400_000)) },
    });
  });

  test("records no expiry when --ttl is absent", async () => {
    const client = stubClient();
    using _logger = silenceLogger("out", "success", "warn", "info");

    await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west"], { deps });

    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("fails when the expiry write cannot be confirmed, naming the recovery command", async () => {
    stubClient({ setMetadata: () => Promise.reject(new Error("permission denied")) });
    using _logger = silenceLogger("out", "success", "warn", "info", "error");

    const result = await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--ttl", "24h"],
      { deps },
    );

    expect(result.success).toBe(false);
    const error = result.success ? undefined : result.error;
    expect(isCLIError(error) && error.code).toBe("WORKSPACE_TTL_WRITE_FAILED");
    expect(isCLIError(error) && error.next).toEqual({
      command: "tailor",
      args: ["workspace", "ttl", "set", "--ttl", "24h", `--workspace-id=${validUUID}`],
    });
  });

  test("keeps the run's --profile on the recovery command", async () => {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "u@example.com": {
          storage: "file",
          token_expires_at: "2099-12-31T00:00:00Z",
          access_token: "mock-token",
        },
      },
      profiles: { dev: { user: "u@example.com", workspace_id: validUUID } },
      current_user: null,
    });
    stubClient({ setMetadata: () => Promise.reject(new Error("permission denied")) });
    using _logger = silenceLogger("out", "success", "warn", "info", "error");

    const result = await runCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", "--ttl", "24h", "--profile", "dev"],
      { deps },
    );

    expect(result.success).toBe(false);
    const error = result.success ? undefined : result.error;
    expect(isCLIError(error) && error.next?.args).toEqual([
      "workspace",
      "ttl",
      "set",
      "--ttl",
      "24h",
      `--workspace-id=${validUUID}`,
      "--profile=dev",
    ]);
  });

  test("still creates the profile when the expiry write cannot be confirmed", async () => {
    stubClient({ setMetadata: () => Promise.reject(new Error("permission denied")) });
    using _logger = silenceLogger("out", "success", "warn", "info", "error");

    const result = await runCommand(
      createCommand,
      [
        "--name",
        "test-ws",
        "--region",
        "us-west",
        "--ttl",
        "24h",
        "--profile-name",
        "bootstrap",
        "--profile-user",
        "u@example.com",
      ],
      { deps },
    );

    expect(result.success).toBe(false);
    const config = await readPlatformConfig();
    expect(config.profiles.bootstrap?.workspace_id).toBe(validUUID);
  });
});

describe("workspace create with user defaults", () => {
  const defaultOrganizationId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
  const defaultFolderId = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";
  const otherOrganizationId = "cccccccc-3333-4ccc-8ccc-cccccccccccc";
  const profileOrganizationId = "dddddddd-4444-4ddd-8ddd-dddddddddddd";
  let envFilePath: string;

  function seedUserDefaults(defaults: Record<string, string>) {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "u@example.com": {
          storage: "file",
          token_expires_at: "2099-12-31T00:00:00Z",
          access_token: "mock-token",
          ...defaults,
        },
        "p@example.com": {
          storage: "file",
          token_expires_at: "2099-12-31T00:00:00Z",
          access_token: "profile-token",
          default_organization_id: profileOrganizationId,
        },
      },
      profiles: { dev: { user: "p@example.com", workspace_id: validUUID } },
      current_user: "u@example.com",
    });
  }

  aroundEach(async (runTest) => {
    envFilePath = path.join(tempDirForTest("workspace-create-env-"), "workspace-create.env");
    vi.clearAllMocks();
    resetKeyringState();
    for (const name of [
      "TAILOR_PLATFORM_PROFILE",
      "TAILOR_PLATFORM_TOKEN",
      "TAILOR_PLATFORM_URL",
      "TAILOR_PLATFORM_ORGANIZATION_ID",
      "TAILOR_PLATFORM_FOLDER_ID",
    ]) {
      vi.stubEnv(name, undefined);
    }
    seedUserDefaults({
      default_organization_id: defaultOrganizationId,
      default_folder_id: defaultFolderId,
    });
    await runTest();
    vi.unstubAllEnvs();
  });

  async function runCreateWithDefaults(...extraArgs: string[]) {
    using _logger = silenceLogger("out", "success", "warn", "info", "error");
    return await runCliCommand(
      createCommand,
      ["--name", "test-ws", "--region", "us-west", ...extraArgs],
      { deps },
    );
  }

  test("creates the workspace in the user's default organization and folder", async () => {
    const client = stubClient();

    const result = await runCreateWithDefaults();

    expect(result.success).toBe(true);
    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: defaultOrganizationId,
        folderId: defaultFolderId,
      }),
    );
  });

  test("creates the workspace directly under the default organization when no default folder is set", async () => {
    seedUserDefaults({ default_organization_id: defaultOrganizationId });
    const client = stubClient();

    await runCreateWithDefaults();

    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: defaultOrganizationId }),
    );
    expect(createWorkspaceReceivedFolderId(client)).toBe(false);
  });

  test.each(["invalid region", "missing login"])(
    "does not announce creation with defaults after %s",
    async (failure) => {
      const client = stubClient();
      if (failure === "invalid region") {
        client.listAvailableWorkspaceRegions.mockResolvedValue({ regions: [] });
      } else {
        const config = await readPlatformConfig();
        config.users["u@example.com"] = {
          storage: "keyring",
          token_expires_at: "2099-12-31T00:00:00Z",
          default_organization_id: defaultOrganizationId,
          default_folder_id: defaultFolderId,
        };
        writePlatformConfig(config);
      }
      using _logger = silenceLogger("out", "success", "warn", "error");
      using infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

      const result = await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west"], {
        deps,
      });

      expect(result.success).toBe(false);
      expect(client.createWorkspace).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("Creating the workspace in"),
      );
    },
  );

  test("reports the default location it creates the workspace in", async () => {
    stubClient();
    using _logger = silenceLogger("out", "success", "warn", "error");
    using infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    await runCommand(createCommand, ["--name", "test-ws", "--region", "us-west"], { deps });

    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `folder ${defaultFolderId} in organization ${defaultOrganizationId}, the default set by \`tailor user update\``,
      ),
    );
  });

  test.each([
    { source: "--organization-id", setUp: () => ["--organization-id", otherOrganizationId] },
    {
      source: "TAILOR_PLATFORM_ORGANIZATION_ID",
      setUp: () => {
        vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", otherOrganizationId);
        return [];
      },
    },
  ])("ignores both defaults when the organization comes from $source", async ({ setUp }) => {
    const client = stubClient();

    const result = await runCreateWithDefaults(...setUp());

    expect(result.success).toBe(true);
    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: otherOrganizationId }),
    );
    expect(createWorkspaceReceivedFolderId(client)).toBe(false);
  });

  test.each([
    { source: "--folder-id", setUp: () => ["--folder-id", defaultFolderId] },
    {
      source: "TAILOR_PLATFORM_FOLDER_ID",
      setUp: () => {
        vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", defaultFolderId);
        return [];
      },
    },
  ])(
    "rejects a folder from $source without an organization instead of pairing it with the default organization",
    async ({ setUp }) => {
      stubClient();

      const result = await runCreateWithDefaults(...setUp());

      expect(result.success).toBe(false);
      const error = result.success ? undefined : result.error;
      expect(isCLIError(error) && error.code).toBe("WORKSPACE_FOLDER_WITHOUT_ORGANIZATION");
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
    },
  );

  describe.each([true, false])("--env-file with stored defaults: %s", (hasDefaults) => {
    aroundEach(async (runTest) => {
      if (!hasDefaults) seedUserDefaults({});
      await runTest();
    });

    test.each([
      {
        name: "organization",
        folder: false,
        args: [],
        organizationId: otherOrganizationId,
        folderId: undefined,
      },
      {
        name: "organization and folder",
        folder: true,
        args: [],
        organizationId: otherOrganizationId,
        folderId: defaultFolderId,
      },
      {
        name: "organization overridden by a flag",
        folder: false,
        args: ["--organization-id", profileOrganizationId],
        organizationId: profileOrganizationId,
        folderId: undefined,
      },
      {
        name: "folder overridden by a flag",
        folder: true,
        args: ["--folder-id", validUUID],
        organizationId: otherOrganizationId,
        folderId: validUUID,
      },
    ])("uses the $name from an --env-file", async ({ folder, args, organizationId, folderId }) => {
      fs.writeFileSync(
        envFilePath,
        `TAILOR_PLATFORM_ORGANIZATION_ID=${otherOrganizationId}\n${
          folder ? `TAILOR_PLATFORM_FOLDER_ID=${defaultFolderId}\n` : ""
        }`,
      );
      const client = stubClient();

      const result = await runCreateWithDefaults("--env-file", envFilePath, ...args);

      expect(result.success).toBe(true);
      expect(client.createWorkspace).toHaveBeenCalledWith(
        expect.objectContaining(omitUndefined({ organizationId, folderId })),
      );
      expect(createWorkspaceReceivedFolderId(client)).toBe(folderId !== undefined);
    });

    test("rejects a folder-only --env-file before creating a workspace", async () => {
      fs.writeFileSync(envFilePath, `TAILOR_PLATFORM_FOLDER_ID=${defaultFolderId}\n`);
      const client = stubClient();

      const result = await runCreateWithDefaults("--env-file", envFilePath);

      expect(result.success).toBe(false);
      const error = result.success ? undefined : result.error;
      expect(isCLIError(error) && error.code).toBe("WORKSPACE_FOLDER_WITHOUT_ORGANIZATION");
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
      expect(client.createWorkspace).not.toHaveBeenCalled();
    });
  });

  test("names the organizationId option, its flag, and the user default when no organization is found", async () => {
    seedUserDefaults({});
    stubClient();

    await expect(
      createWorkspaceWith(deps, { name: "test-ws", region: "us-west" }),
    ).rejects.toMatchObject({
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
      suggestion:
        "Pass `organizationId` / `--organization-id` (the CLI also reads TAILOR_PLATFORM_ORGANIZATION_ID), or set a default organization with `tailor user update --default-organization-id`.",
    });
  });

  test("does not use the defaults when TAILOR_PLATFORM_TOKEN is set", async () => {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "mock-token");
    const client = stubClient();

    const result = await runCreateWithDefaults();

    expect(result).toMatchObject({
      success: false,
      error: { code: "WORKSPACE_ORGANIZATION_REQUIRED" },
    });
    const error = result.success ? undefined : result.error;
    expect(isCLIError(error) && error.suggestion).not.toContain("tailor user update");
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: "folder",
      line: "TAILOR_PLATFORM_FOLDER_ID=",
      args: ["--organization-id", otherOrganizationId],
      expected: { organizationId: otherOrganizationId, folderId: undefined },
    },
    {
      name: "organization",
      line: "TAILOR_PLATFORM_ORGANIZATION_ID=",
      args: [],
      expected: { organizationId: defaultOrganizationId, folderId: defaultFolderId },
    },
  ])(
    "treats an empty $name line in an --env-file as not given",
    async ({ line, args, expected }) => {
      fs.writeFileSync(envFilePath, `${line}\n`);
      const client = stubClient();

      const result = await runCreateWithDefaults("--env-file", envFilePath, ...args);

      expect(result.success).toBe(true);
      expect(client.createWorkspace).toHaveBeenCalledWith(
        expect.objectContaining(omitUndefined(expected)),
      );
      expect(createWorkspaceReceivedFolderId(client)).toBe(expected.folderId !== undefined);
    },
  );

  test("does not use defaults stored on a legacy user key shared with the default platform", async () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
    const client = stubClient();

    const result = await runCreateWithDefaults();

    expect(result).toMatchObject({
      success: false,
      error: { code: "WORKSPACE_ORGANIZATION_REQUIRED" },
    });
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test.each([
    { source: "--profile", setUp: () => ["--profile", "dev"] },
    {
      source: "an --env-file",
      setUp: () => {
        fs.writeFileSync(envFilePath, "TAILOR_PLATFORM_PROFILE=dev\n");
        return ["--env-file", envFilePath];
      },
    },
  ])("uses the defaults of the profile user selected by $source", async ({ setUp }) => {
    const client = stubClient();

    await runCreateWithDefaults(...setUp());

    expect(deps.initOperatorClient).toHaveBeenCalledWith("profile-token", undefined);
    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: profileOrganizationId }),
    );
    expect(createWorkspaceReceivedFolderId(client)).toBe(false);
  });

  test.each([
    { name: "NotFound", code: Code.NotFound },
    { name: "PermissionDenied", code: Code.PermissionDenied },
  ])("points at the defaults when creating in them fails with $name", async ({ code }) => {
    const client = stubClient();
    client.createWorkspace.mockRejectedValue(
      withErrorDiagnostics(new ConnectError("not accessible", code), {
        context: { method: "CreateWorkspace" },
      }),
    );

    const result = await runCreateWithDefaults();

    expect(result.success).toBe(false);
    const error = result.success ? undefined : result.error;
    expect(error).toBeInstanceOf(ConnectError);
    const diagnostics = getErrorDiagnostics(error as Error);
    expect(diagnostics.suggestion).toContain("tailor user update");
    expect(diagnostics.suggestion).toContain(
      "or pass `organizationId` / `--organization-id` (and `folderId` / `--folder-id`) to choose another location.",
    );
    expect(diagnostics.context).toEqual({
      method: "CreateWorkspace",
      defaultOrganizationId,
      defaultFolderId,
    });
  });

  test("leaves a region lookup failure alone even when the defaults are in use", async () => {
    const client = stubClient();
    client.listAvailableWorkspaceRegions.mockRejectedValue(
      new ConnectError("denied", Code.PermissionDenied),
    );

    const result = await runCreateWithDefaults();

    expect(result.success).toBe(false);
    const error = result.success ? undefined : result.error;
    expect(getErrorDiagnostics(error as Error).suggestion ?? "").not.toContain("user update");
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test("leaves a failure with an explicit organization alone", async () => {
    const client = stubClient();
    client.createWorkspace.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCreateWithDefaults("--organization-id", otherOrganizationId);

    expect(result.success).toBe(false);
    const error = result.success ? undefined : result.error;
    expect(getErrorDiagnostics(error as Error).suggestion ?? "").not.toContain("user update");
  });

  test("uses the same user defaults for programmatic createWorkspace()", async () => {
    const client = stubClient();

    await createWorkspaceWith(deps, { name: "test-ws", region: "us-west" });

    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: defaultOrganizationId, folderId: defaultFolderId }),
    );
  });

  test("keeps an explicit programmatic organization independent of the defaults", async () => {
    const client = stubClient();

    await createWorkspaceWith(deps, {
      name: "test-ws",
      region: "us-west",
      organizationId: otherOrganizationId,
    });

    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: otherOrganizationId }),
    );
    expect(createWorkspaceReceivedFolderId(client)).toBe(false);
  });

  test("ignores user defaults for an environment-authenticated programmatic call", async () => {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "env-token");
    const client = stubClient();

    await expect(
      createWorkspaceWith(deps, { name: "test-ws", region: "us-west" }),
    ).rejects.toMatchObject({
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
    });
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test("rejects a programmatic folder without an organization before contacting the Platform", async () => {
    await expect(
      createWorkspaceWith(deps, { name: "test-ws", region: "us-west", folderId: defaultFolderId }),
    ).rejects.toMatchObject({ code: "WORKSPACE_FOLDER_WITHOUT_ORGANIZATION" });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });
});
