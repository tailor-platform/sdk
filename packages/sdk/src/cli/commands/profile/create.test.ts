import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import * as path from "pathe";
import {
  afterEach,
  aroundEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { resetKeyringState } from "#/cli/platform/token-store";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { writeHeldConfigLock } from "#/cli/test-helpers/config-lock";
import { fakeKeyringPasswords } from "#/cli/test-helpers/fake-keyring";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  type PlatformHttpRoute,
  platformHttpForTest,
  platformOAuth2Paths,
} from "#/cli/test-helpers/platform-http";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { createCommand, createProfileWith } from "./create";

const validUUID = "12345678-1234-4abc-8def-123456789012";
const otherUUID = "abcdef12-3456-4abc-8def-abcdef123456";

const refreshRoute: Record<string, PlatformHttpRoute> = {
  [`POST ${platformOAuth2Paths.token}`]: () =>
    Response.json({
      token_type: "Bearer",
      access_token: "new-access-token",
      refresh_token: "new-refresh-token",
      expires_in: 3600,
    }),
};

const listedWorkspaces = { workspaces: [{ id: validUUID }], nextPageToken: "" };

let configDir: string;

aroundEach(async (runTest) => {
  configDir = tempPlatformConfigDirForTest();
  await runTest();
});

describe("profile create with a migrating legacy email user", () => {
  beforeEach(() => {
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("writes the resolved subject as profile.user when the legacy email key migrates", async () => {
    using _logger = silenceLogger("out", "success");

    const pastDate = new Date(Date.now() - 3600 * 1000).toISOString();
    platformHttpForTest({
      ...refreshRoute,
      "GET /auth/platform/userinfo": () =>
        Response.json({ sub: "platform-user-sub", email: "legacy@example.com" }),
    });
    const deps = fakeCliDeps({ client: mockOperatorClient({ listWorkspaces: listedWorkspaces }) });

    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "legacy@example.com": {
          access_token: "expired-access-token",
          refresh_token: "refresh",
          token_expires_at: pastDate,
          storage: "file",
        },
      },
      profiles: {},
      current_user: "legacy@example.com",
    });

    await runCommand(
      createCommand,
      ["myprofile", "--user", "legacy@example.com", "--workspace-id", validUUID],
      { deps },
    );

    const config = await readPlatformConfig();
    expect(config.profiles.myprofile?.user).toBe("platform-user-sub");
    expect(config.users["platform-user-sub"]).toMatchObject({ storage: "keyring" });
    expect(fakeKeyringPasswords.get("tailor-platform-cli:platform-user-sub")).toBe(
      JSON.stringify({ accessToken: "new-access-token", refreshToken: "new-refresh-token" }),
    );
    expect(config.users["legacy@example.com"]).toBeUndefined();
  });
});

describe("profile create while another process updates the config", () => {
  beforeEach(() => {
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("does not overwrite a profile another process created while the token was refreshed", async () => {
    const deps = fakeCliDeps();
    platformHttpForTest(refreshRoute);
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "platform-user-sub": {
          storage: "file",
          access_token: "expired-access-token",
          refresh_token: "refresh",
          token_expires_at: new Date(Date.now() - 1000).toISOString(),
        },
      },
      profiles: {},
      current_user: "platform-user-sub",
    });
    const otherProfile = { user: "platform-user-sub", workspace_id: otherUUID };
    const lockPath = path.join(configDir, "config.yaml.lock");
    writeHeldConfigLock(lockPath);
    setTimeout(() => {
      void (async () => {
        const config = await readPlatformConfig();
        config.profiles.myprofile = otherProfile;
        writePlatformConfig(config);
        fs.rmSync(lockPath);
      })();
    }, 100);

    const result = await runCommand(
      createCommand,
      ["myprofile", "--user", "platform-user-sub", "--workspace-id", validUUID],
      { deps },
    );

    expect(result).toMatchObject({ success: false, error: { code: "PROFILE_EXISTS" } });
    expect((await readPlatformConfig()).profiles.myprofile).toEqual(otherProfile);
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("keeps a profile another process created while the workspaces were listed", async () => {
    using _logger = silenceLogger("out", "success");
    const otherProfile = { user: "platform-user-sub", workspace_id: otherUUID };
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        listWorkspaces: async () => {
          const config = await readPlatformConfig();
          config.profiles.other = otherProfile;
          writePlatformConfig(config);
          return listedWorkspaces;
        },
      }),
    });
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "platform-user-sub": {
          storage: "file",
          access_token: "valid-access-token",
          refresh_token: "refresh",
          token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
        },
      },
      profiles: {},
      current_user: "platform-user-sub",
    });

    await runCommand(
      createCommand,
      ["myprofile", "--user", "platform-user-sub", "--workspace-id", validUUID],
      { deps },
    );

    const { profiles } = await readPlatformConfig();
    expect([profiles.other, profiles.myprofile?.workspace_id]).toEqual([otherProfile, validUUID]);
  });

  test.each([
    {
      invalid: "a console URL that is not a URL",
      options: { consoleUrl: "not-a-url" },
      message: 'console URL "not-a-url" is not a URL',
    },
    {
      invalid: "machineUserOverride deny without machineUser",
      options: { machineUserOverride: "deny" as const },
      message:
        '`machineUserOverride: "deny"` / `--machine-user-override deny` requires `machineUser` / `--machine-user`.',
    },
  ])("rejects $invalid before it reads or writes anything", async ({ options, message }) => {
    const deps = fakeCliDeps();
    await expect(
      createProfileWith(deps, {
        name: "myprofile",
        user: "platform-user-sub",
        workspaceId: validUUID,
        ...options,
      }),
    ).rejects.toThrow(message);
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
    expect((await readPlatformConfig()).profiles.myprofile).toBeUndefined();
  });
});

describe("createProfile with the platform taken from the environment", () => {
  let deps: FakeCliDeps;

  beforeEach(() => {
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    deps = fakeCliDeps({ client: mockOperatorClient({ listWorkspaces: listedWorkspaces }) });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function loginOn(userKey: string) {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        [userKey]: {
          storage: "file",
          access_token: "valid-access-token",
          refresh_token: "refresh",
          token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
        },
      },
      profiles: {},
      current_user: userKey,
    });
  }

  test("saves the platform a custom TAILOR_PLATFORM_URL names, so the profile does not fall back to the default platform", async () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
    loginOn("https://api.dev.tailor.tech|platform-user-sub");

    const created = await createProfileWith(deps, {
      name: "myprofile",
      user: "platform-user-sub",
      workspaceId: validUUID,
    });

    expect(created.platformUrl).toBe("https://api.dev.tailor.tech");
    expect((await readPlatformConfig()).profiles.myprofile?.platform_url).toBe(
      "https://api.dev.tailor.tech",
    );
  });

  test("saves no platform when the environment names the default one, as a plugin the CLI starts always does", async () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.tailor.tech");
    loginOn("platform-user-sub");

    const created = await createProfileWith(deps, {
      name: "myprofile",
      user: "platform-user-sub",
      workspaceId: validUUID,
    });

    expect(created.platformUrl).toBeUndefined();
    expect((await readPlatformConfig()).profiles.myprofile?.platform_url).toBeUndefined();
  });

  test.each([
    { token: "a valid", expiresAt: Date.now() + 3600 * 1000 },
    { token: "an expired", expiresAt: Date.now() - 1000 },
  ])(
    "stops waiting for the config file another command holds when the signal aborts, refreshing and writing nothing, with $token token",
    async ({ expiresAt }) => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "platform-user-sub": {
            storage: "file",
            access_token: "access-token",
            refresh_token: "refresh",
            token_expires_at: new Date(expiresAt).toISOString(),
          },
        },
        profiles: {},
        current_user: "platform-user-sub",
      });
      const refresh = vi.fn(refreshRoute[`POST ${platformOAuth2Paths.token}`]);
      platformHttpForTest({ [`POST ${platformOAuth2Paths.token}`]: refresh });
      const heldLock = path.join(configDir, "config.yaml.lock");
      writeHeldConfigLock(heldLock);
      const controller = new AbortController();
      const reason = new Error("stop");
      setTimeout(() => controller.abort(reason), 50);
      const release = setTimeout(() => fs.rmSync(heldLock, { force: true }), 400);
      onTestFinished(() => clearTimeout(release));

      await expect(
        createProfileWith(deps, {
          name: "myprofile",
          user: "platform-user-sub",
          workspaceId: validUUID,
          signal: controller.signal,
        }),
      ).rejects.toBe(reason);
      expect((await readPlatformConfig()).profiles).toEqual({});
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  test("rejects with the signal's reason when it aborts while the workspaces are listed", async () => {
    loginOn("platform-user-sub");
    const controller = new AbortController();
    const reason = new Error("stop");
    const listing = fakeCliDeps({
      client: mockOperatorClient({
        listWorkspaces: async () => {
          controller.abort(reason);
          throw ConnectError.from(reason, Code.Canceled);
        },
      }),
    });

    await expect(
      createProfileWith(listing, {
        name: "myprofile",
        user: "platform-user-sub",
        workspaceId: validUUID,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
  });

  test("keeps the platform given in the options over the environment", async () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
    loginOn("https://api.stg.tailor.tech|platform-user-sub");

    const created = await createProfileWith(deps, {
      name: "myprofile",
      user: "platform-user-sub",
      workspaceId: validUUID,
      platformUrl: "https://api.stg.tailor.tech",
    });

    expect(created.platformUrl).toBe("https://api.stg.tailor.tech");
  });
});
