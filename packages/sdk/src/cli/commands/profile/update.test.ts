import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import * as path from "pathe";
import { aroundEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { resetKeyringState } from "#/cli/platform/token-store";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { writeHeldConfigLock } from "#/cli/test-helpers/config-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  type PlatformHttpRequest,
  type PlatformHttpRoute,
  platformHttpForTest,
  platformOAuth2Paths,
} from "#/cli/test-helpers/platform-http";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { updateCommand } from "./update";

function writeProfiles(profiles: Parameters<typeof writePlatformConfig>[0]["profiles"]) {
  writePlatformConfig({
    version: 3,
    min_sdk_version: "2.0.0",
    users: {},
    profiles,
    current_user: null,
  });
}

function storedLogin(accessToken: string) {
  return {
    storage: "file" as const,
    access_token: accessToken,
    token_expires_at: "2099-12-31T00:00:00.000Z",
  };
}

function expiredLogin(accessToken: string, refreshToken: string) {
  return {
    storage: "file" as const,
    access_token: accessToken,
    refresh_token: refreshToken,
    token_expires_at: new Date(Date.now() - 1000).toISOString(),
  };
}

function refreshRoute(accessToken: string): Record<string, PlatformHttpRoute> {
  return {
    [`POST ${platformOAuth2Paths.token}`]: () =>
      Response.json({
        token_type: "Bearer",
        access_token: accessToken,
        refresh_token: "refreshed-refresh",
        expires_in: 3600,
      }),
  };
}

function refreshRequests(requests: PlatformHttpRequest[]) {
  return requests
    .filter(({ url }) => url.pathname === platformOAuth2Paths.token)
    .map(({ url, body }) => ({
      origin: url.origin,
      params: Object.fromEntries(new URLSearchParams(body)),
    }));
}

function workspacesClient(workspaceId: string) {
  return mockOperatorClient({
    listWorkspaces: { workspaces: [{ id: workspaceId }], nextPageToken: "" },
  });
}

const validUUID = "12345678-1234-4abc-8def-123456789012";

let configDir: string;
let deps: FakeCliDeps;

aroundEach(async (runTest) => {
  configDir = tempPlatformConfigDirForTest();
  deps = fakeCliDeps();
  resetKeyringState();
  vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);

  await runTest();

  vi.unstubAllEnvs();
});

describe("profile update --permission", () => {
  aroundEach(async (runTest) => {
    writeProfiles({
      rw: { user: "u@example.com", workspace_id: validUUID },
      ro: { user: "u@example.com", workspace_id: validUUID, readonly: true },
    });
    await runTest();
  });

  test("sets readonly: true on disk and skips remote validation when only --permission read is passed", async () => {
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["rw", "--permission", "read"], { deps });

    const config = await readPlatformConfig();
    expect(config.profiles.rw?.readonly).toBe(true);

    // Key behavioral guarantee: no token / workspace lookup happens for a
    // pure permission toggle. Otherwise users could not lift readonly when
    // their saved token has expired or the workspace has been removed.
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("clears readonly when --permission write is passed and skips remote validation", async () => {
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["ro", "--permission", "write"], { deps });

    const config = await readPlatformConfig();
    // We don't store readonly: false; the field should be absent.
    expect(config.profiles.ro?.readonly).toBeUndefined();

    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("performs remote validation when --user is also passed (permission does not bypass it)", async () => {
    using _logger = silenceLogger("out", "success");
    deps.initOperatorClient.mockResolvedValue(workspacesClient(validUUID));

    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "old@example.com": storedLogin("old-user-token"),
        "new@example.com": storedLogin("new-user-token"),
      },
      profiles: {
        rw: { user: "old@example.com", workspace_id: validUUID },
      },
      current_user: null,
    });

    await runCommand(updateCommand, ["rw", "--user", "new@example.com", "--permission", "read"], {
      deps,
    });

    expect(deps.initOperatorClient).toHaveBeenCalledExactlyOnceWith("new-user-token", undefined);

    const config = await readPlatformConfig();
    expect(config.profiles.rw?.user).toBe("new@example.com");
    expect(config.profiles.rw?.readonly).toBe(true);
  });

  test("persists the resolved subject when only --workspace-id is updated for a legacy email user", async () => {
    using _logger = silenceLogger("out", "success");
    const newUUID = "abcdef12-3456-4abc-8def-abcdef123456";
    const requests = platformHttpForTest({
      ...refreshRoute("refreshed-access"),
      "GET /auth/platform/userinfo": () =>
        Response.json({ sub: "platform-user-sub", email: "legacy@example.com" }),
    });
    deps.initOperatorClient.mockResolvedValue(workspacesClient(newUUID));

    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: { "legacy@example.com": expiredLogin("expired-access", "legacy-refresh") },
      profiles: {
        rw: { user: "legacy@example.com", workspace_id: validUUID },
      },
      current_user: null,
    });

    await runCommand(updateCommand, ["rw", "--workspace-id", newUUID], { deps });

    expect(refreshRequests(requests)).toEqual([
      {
        origin: "https://api.tailor.tech",
        params: expect.objectContaining({
          grant_type: "refresh_token",
          refresh_token: "legacy-refresh",
        }),
      },
    ]);
    expect(deps.initOperatorClient).toHaveBeenCalledExactlyOnceWith("refreshed-access", undefined);

    const config = await readPlatformConfig();
    expect(config.profiles.rw?.user).toBe("platform-user-sub");
    expect(config.profiles.rw?.workspace_id).toBe(newUUID);
  });

  test("keeps the updated profile in authentication failure recovery", async () => {
    await expect(
      runCommand(updateCommand, ["rw", "--workspace-id", validUUID], { deps }),
    ).resolves.toMatchObject({
      success: false,
      error: {
        code: "AUTH_USER_NOT_FOUND",
        next: { command: "tailor", args: ["login", "--profile=rw", "--help"] },
        context: { profile: "rw" },
      },
    });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("keeps the token refreshed while validating the workspace", async () => {
    using _logger = silenceLogger("out", "success");
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const newUUID = "abcdef12-3456-4abc-8def-abcdef123456";
    const refreshedExpiresAt = Date.now() + 3600 * 1000;
    platformHttpForTest(refreshRoute("refreshed-access"));
    deps.initOperatorClient.mockResolvedValue(workspacesClient(newUUID));
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: { "platform-user-sub": expiredLogin("expired-access", "expired-refresh") },
      profiles: { rw: { user: "platform-user-sub", workspace_id: validUUID } },
      current_user: null,
    });

    await runCommand(updateCommand, ["rw", "--workspace-id", newUUID], { deps });

    const config = await readPlatformConfig();
    expect(config.profiles.rw?.workspace_id).toBe(newUUID);
    expect(config.users["platform-user-sub"]?.token_expires_at).toBe(
      new Date(refreshedExpiresAt).toISOString(),
    );
  });

  test("fails when another process removed the profile while the token was refreshed", async () => {
    platformHttpForTest(refreshRoute("refreshed-access"));
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: { "platform-user-sub": expiredLogin("expired-access", "expired-refresh") },
      profiles: { rw: { user: "platform-user-sub", workspace_id: validUUID } },
      current_user: null,
    });
    const lockPath = path.join(configDir, "config.yaml.lock");
    writeHeldConfigLock(lockPath);
    setTimeout(() => {
      void (async () => {
        const config = await readPlatformConfig();
        delete config.profiles.rw;
        writePlatformConfig(config);
        fs.rmSync(lockPath);
      })();
    }, 100);

    const result = await runCommand(updateCommand, ["rw", "--workspace-id", validUUID], { deps });

    expect(result).toMatchObject({ success: false, error: { code: "PROFILE_NOT_FOUND" } });
    expect((await readPlatformConfig()).profiles.rw).toBeUndefined();
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });
});

describe("profile update --machine-user", () => {
  aroundEach(async (runTest) => {
    writeProfiles({
      myprofile: { user: "u@example.com", workspace_id: validUUID },
    });
    await runTest();
  });

  test("sets machine_user on disk and skips remote validation", async () => {
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["myprofile", "--machine-user", "bot"], { deps });

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.machine_user).toBe("bot");

    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("clears machine_user when empty string is passed", async () => {
    writeProfiles({
      myprofile: { user: "u@example.com", workspace_id: validUUID, machine_user: "bot" },
    });
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["myprofile", "--machine-user", ""]);

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.machine_user).toBeUndefined();
  });
});

describe("profile update --platform", () => {
  function platformLogins() {
    return {
      "u@example.com": storedLogin("default-token"),
      "https://api.dev.tailor.tech|u@example.com": storedLogin("dev-token"),
    };
  }

  aroundEach(async (runTest) => {
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    vi.stubEnv("TAILOR_PLATFORM_URL", undefined);
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", undefined);
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", undefined);
    deps.initOperatorClient.mockResolvedValue(workspacesClient(validUUID));
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: platformLogins(),
      profiles: {
        myprofile: { user: "u@example.com", workspace_id: validUUID },
      },
      current_user: null,
    });

    await runTest();

    vi.unstubAllEnvs();
  });

  test("stores platform settings and validates the workspace against that platform", async () => {
    const requests = platformHttpForTest({
      ...refreshRoute("refreshed-dev-token"),
      "GET /auth/platform/userinfo": () =>
        Response.json({ sub: "platform-user-sub", email: "u@example.com" }),
    });
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        ...platformLogins(),
        "https://api.dev.tailor.tech|u@example.com": expiredLogin(
          "expired-dev-token",
          "dev-refresh",
        ),
      },
      profiles: {
        myprofile: { user: "u@example.com", workspace_id: validUUID },
      },
      current_user: null,
    });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(
      updateCommand,
      [
        "myprofile",
        "--platform-url",
        "https://api.dev.tailor.tech",
        "--oauth2-client-id",
        "dev-client",
        "--console-url",
        "https://console.dev.tailor.tech",
      ],
      { deps },
    );

    const expectedPlatformConfig = {
      platformUrl: "https://api.dev.tailor.tech",
      oauth2ClientId: "dev-client",
      consoleUrl: "https://console.dev.tailor.tech",
    };
    expect(refreshRequests(requests)).toEqual([
      {
        origin: "https://api.dev.tailor.tech",
        params: expect.objectContaining({ refresh_token: "dev-refresh", client_id: "dev-client" }),
      },
    ]);
    expect(deps.initOperatorClient).toHaveBeenCalledWith(
      "refreshed-dev-token",
      expectedPlatformConfig,
    );

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile).toMatchObject({
      platform_url: "https://api.dev.tailor.tech",
      oauth2_client_id: "dev-client",
      console_url: "https://console.dev.tailor.tech",
    });
    expect(JSON.parse(stdout.output)).toMatchObject({
      platformUrl: "https://api.dev.tailor.tech",
      oauth2ClientId: "dev-client",
      consoleUrl: "https://console.dev.tailor.tech",
    });
  });

  test("clears platform settings when empty strings are passed", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: platformLogins(),
      profiles: {
        myprofile: {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
          oauth2_client_id: "dev-client",
          console_url: "https://console.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    using _logger = silenceLogger("out", "success");

    await runCommand(
      updateCommand,
      ["myprofile", "--platform-url", "", "--oauth2-client-id", "", "--console-url", ""],
      { deps },
    );

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.platform_url).toBeUndefined();
    expect(config.profiles.myprofile?.oauth2_client_id).toBeUndefined();
    expect(config.profiles.myprofile?.console_url).toBeUndefined();
  });

  test("uses the existing platform URL for token lookup when clearing only platform-url", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: platformLogins(),
      profiles: {
        myprofile: {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
          oauth2_client_id: "dev-client",
          console_url: "https://console.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    using _logger = silenceLogger("out", "success");

    await runCommand(updateCommand, ["myprofile", "--platform-url", ""], { deps });

    expect(deps.initOperatorClient).toHaveBeenCalledWith("dev-token", {
      oauth2ClientId: "dev-client",
      consoleUrl: "https://console.dev.tailor.tech",
    });
  });

  test("rejects invalid platform URLs before writing config", async () => {
    const result = await runCommand(updateCommand, ["myprofile", "--platform-url", "not-a-url"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(deps.initOperatorClient).not.toHaveBeenCalled();

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.platform_url).toBeUndefined();
  });
});

describe("profile update --machine-user-override", () => {
  aroundEach(async (runTest) => {
    writeProfiles({
      myprofile: { user: "u@example.com", workspace_id: validUUID, machine_user: "bot" },
    });
    await runTest();
  });

  test("persists machine_user_override: deny and skips remote validation", async () => {
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["myprofile", "--machine-user-override", "deny"], { deps });

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.machine_user_override).toBe("deny");

    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("removes machine_user_override when allow is passed", async () => {
    writeProfiles({
      myprofile: {
        user: "u@example.com",
        workspace_id: validUUID,
        machine_user: "bot",
        machine_user_override: "deny",
      },
    });
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["myprofile", "--machine-user-override", "allow"]);

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.machine_user_override).toBeUndefined();
  });

  test("errors when deny is set with no machine user present", async () => {
    writeProfiles({
      myprofile: { user: "u@example.com", workspace_id: validUUID },
    });
    const result = await runCommand(updateCommand, [
      "myprofile",
      "--machine-user-override",
      "deny",
    ]);
    expect(result.success).toBe(false);
    expect((result as { error?: Error }).error?.message).toContain(
      "--machine-user-override deny requires --machine-user.",
    );
  });

  test("errors when machine-user is cleared while deny remains", async () => {
    writeProfiles({
      myprofile: {
        user: "u@example.com",
        workspace_id: validUUID,
        machine_user: "bot",
        machine_user_override: "deny",
      },
    });
    const result = await runCommand(updateCommand, ["myprofile", "--machine-user", ""]);
    expect(result.success).toBe(false);
    expect((result as { error?: Error }).error?.message).toContain("--machine-user-override allow");
  });

  test("clears machine_user and machine_user_override together", async () => {
    writeProfiles({
      myprofile: {
        user: "u@example.com",
        workspace_id: validUUID,
        machine_user: "bot",
        machine_user_override: "deny",
      },
    });
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, [
      "myprofile",
      "--machine-user",
      "",
      "--machine-user-override",
      "allow",
    ]);

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.machine_user).toBeUndefined();
    expect(config.profiles.myprofile?.machine_user_override).toBeUndefined();
  });

  test("unrelated update succeeds when stored deny has no machine user (hand-edited config)", async () => {
    writeProfiles({
      myprofile: {
        user: "u@example.com",
        workspace_id: validUUID,
        machine_user_override: "deny",
      },
    });
    using _logger = silenceLogger("out", "success");
    await runCommand(updateCommand, ["myprofile", "--permission", "write"]);

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.readonly).toBeUndefined();
    expect(config.profiles.myprofile?.machine_user_override).toBe("deny");
  });

  test("output includes machineUserOverride when machine_user is present", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    await runCommand(updateCommand, ["myprofile", "--machine-user-override", "deny"]);

    const parsed = JSON.parse(stdout.output) as Record<string, unknown>;
    expect(parsed.machineUser).toBe("bot");
    expect(parsed.machineUserOverride).toBe("deny");
  });
});
