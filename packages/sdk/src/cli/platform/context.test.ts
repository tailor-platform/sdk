import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { parseYAML, stringifyYAML } from "confbox";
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
import { loadEnvFiles } from "#/cli/args/args";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { isCLIError } from "#/cli/errors/errors";
import { collectWarnings, resetPrintedWarnings } from "#/cli/errors/warnings";
import { writeHeldConfigLock } from "#/cli/test-helpers/config-lock";
import { invalidYAMLPlatformConfig, storedTokenMarker } from "#/cli/test-helpers/platform-config";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { logger } from "#/cli/ui/logger";
import { findAccessTokenSource } from "./client";
import {
  fetchLatestToken,
  loadAuthStatus,
  loadConsoleBaseUrl,
  loadAccessToken,
  settleCredentialRefreshes,
  loadMachineUserName,
  loadPlatformClientConfig,
  loadWorkspaceId,
  platformConfigFromProfile,
  readPlatformConfig,
  saveUserTokens,
  tryLoadWorkspaceId,
  writePlatformConfig,
  loadStoredAccessTokenWithoutRefresh,
  loadStoredUserTokens,
  platformConfigExists,
} from "./context";
import { isKeyringAvailable, resetKeyringState } from "./token-store";
import type * as ArgsModule from "#/cli/args/args";
import type * as ClientModule from "./client";

const keyringPasswords = vi.hoisted(() => new Map<string, string>());
const keyringSetPasswordFailure = vi.hoisted(() => ({ error: undefined as Error | undefined }));
const keyringGetPassword = vi.hoisted(() => vi.fn<(key: string) => string | null>());
const keyringModuleFailure = vi.hoisted(() => ({ error: undefined as Error | undefined }));
const commandRun = vi.hoisted(() => ({ argsApplied: false }));

vi.mock("#/cli/args/args", async (importOriginal) => ({
  ...(await importOriginal<typeof ArgsModule>()),
  globalArgsApplied: () => commandRun.argsApplied,
}));

let configDir: string;

aroundEach(async (runTest) => {
  configDir = tempPlatformConfigDirForTest();
  await runTest();
});

vi.mock("@napi-rs/keyring", () => ({
  get Entry() {
    if (keyringModuleFailure.error) throw keyringModuleFailure.error;
    return KeyringEntry;
  },
}));

const KeyringEntry = vi.hoisted(
  () =>
    class {
      private key: string;
      constructor(service: string, account: string) {
        this.key = `${service}:${account}`;
      }
      setPassword(password: string) {
        if (keyringSetPasswordFailure.error) throw keyringSetPasswordFailure.error;
        keyringPasswords.set(this.key, password);
      }
      getPassword(): string | null {
        return keyringGetPassword(this.key);
      }
      deletePassword() {
        keyringPasswords.delete(this.key);
      }
    },
);

const clientMocks = vi.hoisted(() => ({
  fetchUserInfo: vi.fn(),
  getEndpoint: vi.fn(),
  refreshToken: vi.fn(),
}));

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof ClientModule>();
  return {
    ...actual,
    fetchUserInfo: clientMocks.fetchUserInfo,
    initOAuth2Client: () => ({
      getEndpoint: clientMocks.getEndpoint,
      refreshToken: clientMocks.refreshToken,
    }),
  };
});

function writeFuturePlatformConfig() {
  const configPath = path.join(configDir, "config.yaml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(
    configPath,
    "version: 999\nmin_sdk_version: 999.0.0\nusers: {}\nprofiles: {}\ncurrent_user: null\n",
  );
}

function rawConfigPath(): string {
  return path.join(configDir, "config.yaml");
}

type RawConfig = {
  version: number;
  users: Record<string, Record<string, unknown>>;
  profiles: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};

function writeRawConfig(config: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(rawConfigPath()), { recursive: true });
  fs.writeFileSync(rawConfigPath(), stringifyYAML(config));
}

function readRawConfig(): RawConfig {
  return parseYAML<RawConfig>(fs.readFileSync(rawConfigPath(), "utf-8"));
}

const unknownProfileError = {
  code: "PROFILE_NOT_FOUND",
  message: 'Profile "nonexistent" not found',
  suggestion: expect.stringContaining("tailor profile list"),
};

beforeEach(() => {
  clientMocks.fetchUserInfo.mockReset();
  clientMocks.getEndpoint.mockReset();
  clientMocks.getEndpoint.mockResolvedValue("https://api.example/oauth2/token");
  clientMocks.refreshToken.mockReset();
  keyringPasswords.clear();
  keyringSetPasswordFailure.error = undefined;
  keyringModuleFailure.error = undefined;
  resetKeyringState();
  resetPrintedWarnings();
  commandRun.argsApplied = false;
  keyringGetPassword.mockReset();
  keyringGetPassword.mockImplementation((key) => keyringPasswords.get(key) ?? null);
});

describe("loadWorkspaceId", () => {
  const originalEnv = process.env;
  const validUUID = "12345678-1234-4abc-8def-123456789012";
  const otherUUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const invalidUUID = "not-a-uuid";

  beforeEach(() => {
    vi.resetModules();
    clientMocks.refreshToken.mockReset();
    resetKeyringState();
    process.env = { ...originalEnv };
    delete process.env.TAILOR_PLATFORM_WORKSPACE_ID;
    delete process.env.TAILOR_PLATFORM_PROFILE;
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("opts.workspaceId", () => {
    test("returns workspaceId from options when provided", async () => {
      const result = await loadWorkspaceId({ workspaceId: validUUID });
      expect(result).toBe(validUUID);
    });

    test("opts.workspaceId takes precedence over an unreadable env profile config", async () => {
      process.env.TAILOR_PLATFORM_PROFILE = "envprofile";
      writeFuturePlatformConfig();

      const result = await loadWorkspaceId({ workspaceId: validUUID });

      expect(result).toBe(validUUID);
    });

    test("throws error when opts.workspaceId is invalid UUID", async () => {
      await expect(loadWorkspaceId({ workspaceId: invalidUUID })).rejects.toMatchObject({
        code: "WORKSPACE_ID_INVALID",
        message: "Invalid value from `workspaceId` / `--workspace-id`: must be a valid UUID",
      });
    });

    test("rejects an explicitly empty workspaceId instead of falling back", async () => {
      process.env.TAILOR_PLATFORM_WORKSPACE_ID = otherUUID;

      await expect(loadWorkspaceId({ workspaceId: "" })).rejects.toThrow(
        "Invalid value from `workspaceId` / `--workspace-id`: must be a valid UUID",
      );
    });

    test("opts.workspaceId takes precedence over env variable", async () => {
      process.env.TAILOR_PLATFORM_WORKSPACE_ID = otherUUID;
      const result = await loadWorkspaceId({ workspaceId: validUUID });
      expect(result).toBe(validUUID);
    });
  });

  describe("env.TAILOR_PLATFORM_WORKSPACE_ID", () => {
    test("returns workspaceId from env when opts not provided", async () => {
      process.env.TAILOR_PLATFORM_WORKSPACE_ID = validUUID;
      const result = await loadWorkspaceId();
      expect(result).toBe(validUUID);
    });

    test("throws error when env workspaceId is invalid UUID", async () => {
      process.env.TAILOR_PLATFORM_WORKSPACE_ID = invalidUUID;
      await expect(loadWorkspaceId()).rejects.toThrow(
        "Invalid value from TAILOR_PLATFORM_WORKSPACE_ID environment variable: must be a valid UUID",
      );
    });

    describe("with a profile for another workspace", () => {
      beforeEach(() => {
        process.env.TAILOR_PLATFORM_WORKSPACE_ID = validUUID;
        writePlatformConfig({
          version: 3,
          min_sdk_version: "2.0.0",
          users: {},
          profiles: { myprofile: { user: "test", workspace_id: otherUUID } },
          current_user: null,
        });
      });

      const conflict = {
        code: "PROFILE_WORKSPACE_CONFLICT",
        message: `Profile "myprofile" is for workspace ${otherUUID}, but TAILOR_PLATFORM_WORKSPACE_ID names workspace ${validUUID}.`,
        context: {
          profile: "myprofile",
          profileWorkspaceId: otherUUID,
          variableWorkspaceId: validUUID,
        },
      };

      test.each([undefined, "myprofile"])(
        "throws for a given profile (TAILOR_PLATFORM_PROFILE=%s)",
        async (envProfile) => {
          if (envProfile) process.env.TAILOR_PLATFORM_PROFILE = envProfile;

          await expect(loadWorkspaceId({ profile: "myprofile" })).rejects.toMatchObject({
            ...conflict,
            details: expect.stringContaining("shell"),
            suggestion: expect.stringContaining("unset TAILOR_PLATFORM_WORKSPACE_ID"),
          });
        },
      );

      test("names the env file that set the variable", async () => {
        delete process.env.TAILOR_PLATFORM_WORKSPACE_ID;
        const envFile = path.join(configDir, ".env.other");
        const variableWorkspaceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        fs.writeFileSync(envFile, `TAILOR_PLATFORM_WORKSPACE_ID=${variableWorkspaceId}\n`);
        // The CLI loads the files before it parses the arguments, and again while it does.
        loadEnvFiles(envFile, undefined);
        loadEnvFiles(envFile, undefined);

        await expect(loadWorkspaceId({ profile: "myprofile" })).rejects.toMatchObject({
          code: "PROFILE_WORKSPACE_CONFLICT",
          details: expect.stringContaining(envFile),
          suggestion: expect.stringContaining(`from ${envFile}`),
          context: { ...conflict.context, variableWorkspaceId, envFile },
        });
      });

      test.each([
        {
          name: "the given workspace ID",
          options: { profile: "myprofile", workspaceId: otherUUID },
          expected: otherUUID,
        },
        {
          name: "env for a profile from TAILOR_PLATFORM_PROFILE",
          envProfile: "myprofile",
          options: {},
          expected: validUUID,
        },
        {
          name: "the workspace both name, whatever the case of its ID",
          envWorkspaceId: otherUUID.toUpperCase(),
          options: { profile: "myprofile" },
          expected: otherUUID.toUpperCase(),
        },
        {
          name: "the profile's workspace when env is empty",
          envWorkspaceId: "",
          options: { profile: "myprofile" },
          expected: otherUUID,
        },
      ])("returns $name", async ({ envWorkspaceId, envProfile, options, expected }) => {
        if (envWorkspaceId !== undefined) {
          process.env.TAILOR_PLATFORM_WORKSPACE_ID = envWorkspaceId;
        }
        if (envProfile) process.env.TAILOR_PLATFORM_PROFILE = envProfile;

        expect(await loadWorkspaceId(options)).toBe(expected);
      });

      test("goes by the running selection that another copy of the SDK recorded", async () => {
        vi.resetModules();
        const { withWorkspaceSelection } = await import("./context");

        const loaded = withWorkspaceSelection(
          { workspaceId: otherUUID, profile: "myprofile" },
          () => Promise.all([loadWorkspaceId(), loadWorkspaceId({ profile: "myprofile" })]),
        );

        expect(await loaded).toEqual([otherUUID, otherUUID]);
      });

      test("throws for a given profile that does not exist, also with a token set", async () => {
        process.env.TAILOR_PLATFORM_TOKEN = "env-token";

        await expect(loadWorkspaceId({ profile: "nonexistent" })).rejects.toMatchObject(
          unknownProfileError,
        );
      });

      test("throws for a given profile whose config cannot be read", async () => {
        writeFuturePlatformConfig();

        await expect(loadWorkspaceId({ profile: "myprofile" })).rejects.toMatchObject({
          code: "PLATFORM_CONFIG_VERSION_UNSUPPORTED",
        });
      });
    });

    test("env workspace ID takes precedence over an unreadable env profile config", async () => {
      process.env.TAILOR_PLATFORM_PROFILE = "envprofile";
      process.env.TAILOR_PLATFORM_WORKSPACE_ID = validUUID;
      writeFuturePlatformConfig();

      const result = await loadWorkspaceId();

      expect(result).toBe(validUUID);
    });
  });

  describe("opts.profile", () => {
    test("returns workspaceId from profile when opts.profile provided", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: { myprofile: { user: "testuser", workspace_id: validUUID } },
        current_user: null,
      });
      const result = await loadWorkspaceId({ profile: "myprofile" });
      expect(result).toBe(validUUID);
    });

    test("throws error when profile not found", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: {},
        current_user: null,
      });
      await expect(loadWorkspaceId({ profile: "nonexistent" })).rejects.toMatchObject(
        unknownProfileError,
      );
    });

    test("throws error when profile workspace_id is invalid UUID", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: { badprofile: { user: "testuser", workspace_id: invalidUUID } },
        current_user: null,
      });
      await expect(loadWorkspaceId({ profile: "badprofile" })).rejects.toThrow(
        'Invalid value from profile "badprofile": must be a valid UUID',
      );
    });
  });

  describe("env.TAILOR_PLATFORM_PROFILE", () => {
    test("returns workspaceId from env profile when set", async () => {
      process.env.TAILOR_PLATFORM_PROFILE = "envprofile";
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: { envprofile: { user: "testuser", workspace_id: validUUID } },
        current_user: null,
      });
      const result = await loadWorkspaceId();
      expect(result).toBe(validUUID);
    });

    test("opts.profile takes precedence over env profile", async () => {
      process.env.TAILOR_PLATFORM_PROFILE = "envprofile";
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: {
          envprofile: { user: "testuser", workspace_id: otherUUID },
          optsprofile: { user: "testuser", workspace_id: validUUID },
        },
        current_user: null,
      });
      const result = await loadWorkspaceId({ profile: "optsprofile" });
      expect(result).toBe(validUUID);
    });
  });

  describe("error case: no workspace ID source", () => {
    test("returns undefined from optional resolution", async () => {
      await expect(tryLoadWorkspaceId()).resolves.toBeUndefined();
    });

    test("throws error when no workspaceId source is available", async () => {
      await expect(loadWorkspaceId()).rejects.toMatchObject({
        code: "WORKSPACE_ID_REQUIRED",
        message: "Workspace ID not found.",
        suggestion:
          "Specify the workspace ID with `workspaceId` / `--workspace-id`, or set the TAILOR_PLATFORM_WORKSPACE_ID environment variable.",
      });
    });
  });
});

describe("loadMachineUserName", () => {
  const validUUID = "12345678-1234-4abc-8def-123456789012";

  beforeEach(() => {
    vi.resetModules();
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", undefined);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("returns machineUser from opts when provided", async () => {
    const result = await loadMachineUserName({ machineUser: "bot" });
    expect(result).toBe("bot");
  });

  test("opts.machineUser takes precedence over env variable", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "env-bot");
    const result = await loadMachineUserName({ machineUser: "opts-bot" });
    expect(result).toBe("opts-bot");
  });

  test("returns machineUser from env when opts not provided", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "env-bot");
    const result = await loadMachineUserName();
    expect(result).toBe("env-bot");
  });

  test("env takes precedence over profile default", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "env-bot");
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: { myprofile: { user: "u", workspace_id: validUUID, machine_user: "profile-bot" } },
      current_user: null,
    });
    const result = await loadMachineUserName({ profile: "myprofile" });
    expect(result).toBe("env-bot");
  });

  test("returns machine_user from profile when profile provided", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: { myprofile: { user: "u", workspace_id: validUUID, machine_user: "profile-bot" } },
      current_user: null,
    });
    const result = await loadMachineUserName({ profile: "myprofile" });
    expect(result).toBe("profile-bot");
  });

  test("returns undefined when profile has no machine_user", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: { myprofile: { user: "u", workspace_id: validUUID } },
      current_user: null,
    });
    const result = await loadMachineUserName({ profile: "myprofile" });
    expect(result).toBeUndefined();
  });

  test("throws when profile does not exist", async () => {
    await expect(loadMachineUserName({ profile: "nonexistent" })).rejects.toMatchObject(
      unknownProfileError,
    );
  });

  test("returns undefined when nothing is set", async () => {
    const result = await loadMachineUserName();
    expect(result).toBeUndefined();
  });

  test("returns machine_user from env profile when TAILOR_PLATFORM_PROFILE is set", async () => {
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "envprofile");
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        envprofile: { user: "u", workspace_id: validUUID, machine_user: "env-profile-bot" },
      },
      current_user: null,
    });
    const result = await loadMachineUserName();
    expect(result).toBe("env-profile-bot");
  });

  describe("machine_user_override: deny", () => {
    const envOverrideDetails =
      'The machine user is being set to "other-bot" via the TAILOR_PLATFORM_MACHINE_USER_NAME environment variable, which conflicts with this profile\'s pinned machine user "profile-bot".';

    const writeLockedProfile = (profileName: string) => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: {
          [profileName]: {
            user: "u",
            workspace_id: validUUID,
            machine_user: "profile-bot",
            machine_user_override: "deny",
          },
        },
        current_user: null,
      });
    };

    beforeEach(() => {
      writeLockedProfile("locked");
    });

    test("rejects with PROFILE_MACHINE_USER_OVERRIDE_DENIED when opts.machineUser differs", async () => {
      const err = await loadMachineUserName({
        machineUser: "other-bot",
        profile: "locked",
      }).catch((e: unknown) => e);
      expect(isCLIError(err)).toBe(true);
      expect((err as { code?: string }).code).toBe("PROFILE_MACHINE_USER_OVERRIDE_DENIED");
    });

    test("rejects the pinned name qualified by an Auth service the pin does not name", async () => {
      const err = await loadMachineUserName({
        machineUser: "corp-auth/profile-bot",
        profile: "locked",
      }).catch((e: unknown) => e);
      expect((err as { code?: string }).code).toBe("PROFILE_MACHINE_USER_OVERRIDE_DENIED");
    });

    test("shell-quotes the profile in the override suggestion", async () => {
      using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      writeLockedProfile("locked$1");

      const err = await loadMachineUserName({
        machineUser: "other-bot",
        profile: "locked$1",
      }).catch((e: unknown) => e);

      expect((err as { suggestion?: string }).suggestion).toBe(
        "Omit the machine user option, unset TAILOR_PLATFORM_MACHINE_USER_NAME, or run `tailor profile update 'locked$1' --machine-user-override allow`.",
      );
    });

    test("passes a profile that starts with a dash after `--` in the override suggestion", async () => {
      using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      writeLockedProfile("-locked");

      const err = await loadMachineUserName({
        machineUser: "other-bot",
        profile: "-locked",
      }).catch((e: unknown) => e);

      expect((err as { suggestion?: string }).suggestion).toBe(
        "Omit the machine user option, unset TAILOR_PLATFORM_MACHINE_USER_NAME, or run `tailor profile update --machine-user-override allow -- -locked`.",
      );
    });

    test("names a PowerShell and a cmd.exe override command when the Windows shells quote the profile differently", async () => {
      using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      writeLockedProfile("locked$1");

      const err = await loadMachineUserName({
        machineUser: "other-bot",
        profile: "locked$1",
      }).catch((e: unknown) => e);

      expect((err as { suggestion?: string }).suggestion).toBe(
        `Omit the machine user option, unset TAILOR_PLATFORM_MACHINE_USER_NAME, or run \`tailor profile update 'locked$1' --machine-user-override allow\` in PowerShell or \`tailor profile update "locked$1" --machine-user-override allow\` in cmd.exe.`,
      );
    });

    test("rejects with PROFILE_MACHINE_USER_OVERRIDE_DENIED when env var differs", async () => {
      vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "other-bot");
      const err = await loadMachineUserName({ profile: "locked" }).catch((e: unknown) => e);
      expect(isCLIError(err)).toBe(true);
      expect((err as { code?: string }).code).toBe("PROFILE_MACHINE_USER_OVERRIDE_DENIED");
      expect((err as { details?: string }).details).toBe(envOverrideDetails);
    });

    test("reports env var source when the env fallback is passed as opts.machineUser", async () => {
      vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "other-bot");
      const err = await loadMachineUserName({
        machineUser: "other-bot",
        machineUserSource: "env",
        profile: "locked",
      }).catch((e: unknown) => e);
      expect(isCLIError(err)).toBe(true);
      expect((err as { code?: string }).code).toBe("PROFILE_MACHINE_USER_OVERRIDE_DENIED");
      expect((err as { details?: string }).details).toBe(envOverrideDetails);
    });

    test("does not report env var source when opts.machineUser matches env without env source", async () => {
      vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "other-bot");
      const err = await loadMachineUserName({
        machineUser: "other-bot",
        profile: "locked",
      }).catch((e: unknown) => e);
      expect(isCLIError(err)).toBe(true);
      expect((err as { code?: string }).code).toBe("PROFILE_MACHINE_USER_OVERRIDE_DENIED");
      expect((err as { details?: string }).details).toBe(
        'This profile fixes the machine user to "profile-bot" for application-data commands.',
      );
    });

    test("resolves when opts.machineUser matches profile's machine_user", async () => {
      const result = await loadMachineUserName({ machineUser: "profile-bot", profile: "locked" });
      expect(result).toBe("profile-bot");
    });

    test("resolves when env var matches profile's machine_user", async () => {
      vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "profile-bot");
      const result = await loadMachineUserName({ profile: "locked" });
      expect(result).toBe("profile-bot");
    });

    test("resolves to profile's machine_user when nothing explicit is provided", async () => {
      const result = await loadMachineUserName({ profile: "locked" });
      expect(result).toBe("profile-bot");
    });
  });

  test("explicit value wins over profile when profile has machine_user but no override (regression guard)", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        myprofile: { user: "u", workspace_id: validUUID, machine_user: "profile-bot" },
      },
      current_user: null,
    });
    const result = await loadMachineUserName({ machineUser: "explicit-bot", profile: "myprofile" });
    expect(result).toBe("explicit-bot");
  });

  test("explicit value returned when profile in scope does not exist", async () => {
    const result = await loadMachineUserName({ machineUser: "explicit-bot", profile: "missing" });
    expect(result).toBe("explicit-bot");
  });

  test("rejects with MACHINE_USER_NAME_EMPTY when opts.machineUser is an empty string", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "env-bot");
    const err = await loadMachineUserName({ machineUser: "" }).catch((e: unknown) => e);
    expect(isCLIError(err)).toBe(true);
    expect((err as { code?: string }).code).toBe("MACHINE_USER_NAME_EMPTY");
  });

  test("rejects empty opts.machineUser instead of falling back to profile default", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: { myprofile: { user: "u", workspace_id: validUUID, machine_user: "profile-bot" } },
      current_user: null,
    });
    const err = await loadMachineUserName({ machineUser: "", profile: "myprofile" }).catch(
      (e: unknown) => e,
    );
    expect(isCLIError(err)).toBe(true);
    expect((err as { code?: string }).code).toBe("MACHINE_USER_NAME_EMPTY");
  });
});

describe("loadAccessToken", () => {
  const validToken = "valid-access-token";
  const otherToken = "other-access-token";
  const futureDate = new Date(Date.now() + 3600 * 1000).toISOString();
  const pastDate = new Date(Date.now() - 3600 * 1000).toISOString();

  beforeEach(() => {
    vi.resetModules();
    resetKeyringState();
    // Explicitly stub env vars to undefined instead of using vi.unstubAllEnvs().
    // unstubAllEnvs() restores to original values, not undefined, so if these
    // vars are set in the real environment, they would leak into tests.
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
    vi.stubEnv("TAILOR_TOKEN", undefined);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    vi.stubEnv("TAILOR_PLATFORM_URL", undefined);
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", undefined);
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
  });

  describe("env.TAILOR_PLATFORM_TOKEN", () => {
    test("returns token from TAILOR_PLATFORM_TOKEN when set", async () => {
      vi.stubEnv("TAILOR_PLATFORM_TOKEN", validToken);
      const result = await loadAccessToken();
      expect(result).toBe(validToken);
    });

    test("returns token from TAILOR_PLATFORM_TOKEN before reading an unreadable env profile config", async () => {
      vi.stubEnv("TAILOR_PLATFORM_TOKEN", validToken);
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", "envprofile");
      writeFuturePlatformConfig();

      const result = await loadAccessToken();

      expect(result).toBe(validToken);
    });

    test("TAILOR_PLATFORM_TOKEN takes precedence over profile", async () => {
      vi.stubEnv("TAILOR_PLATFORM_TOKEN", validToken);
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: otherToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          myprofile: { user: "testuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
        },
        current_user: null,
      });
      const result = await loadAccessToken({ profile: "myprofile" });
      expect(result).toBe(validToken);
    });
  });

  describe("env.TAILOR_TOKEN", () => {
    test("ignores TAILOR_TOKEN", async () => {
      vi.stubEnv("TAILOR_TOKEN", validToken);
      await expect(loadAccessToken()).rejects.toMatchObject({ code: "AUTH_TOKEN_NOT_FOUND" });
    });
  });

  describe("opts.profile", () => {
    test("returns token from profile when profile provided", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          myprofile: { user: "testuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
        },
        current_user: null,
      });
      const result = await loadAccessToken({ profile: "myprofile" });
      expect(result).toBe(validToken);
    });

    test("throws error when profile not found", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: {},
        current_user: null,
      });
      await expect(loadAccessToken({ profile: "nonexistent" })).rejects.toMatchObject(
        unknownProfileError,
      );
    });

    test("prefers the profile user over current_user", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          currentuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
          profileuser: {
            access_token: otherToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          myprofile: { user: "profileuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
        },
        current_user: "currentuser",
      });
      const result = await loadAccessToken({ profile: "myprofile" });
      expect(result).toBe(otherToken);
    });

    test("returns the token saved for the profile platform URL", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: {
          dev: {
            user: "testuser",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
            platform_url: "https://api.dev.tailor.tech",
          },
        },
        current_user: null,
      });
      const config = await readPlatformConfig();
      await saveUserTokens(
        config,
        "testuser",
        {
          accessToken: validToken,
          refreshToken: "refresh",
        },
        futureDate,
        { platformConfig: { platformUrl: "https://api.dev.tailor.tech" } },
      );
      writePlatformConfig(config);

      const result = await loadAccessToken({ profile: "dev" });

      expect(result).toBe(validToken);
    });

    test("falls back to a legacy user token for a profile platform URL without persisting it", async () => {
      vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          dev: {
            user: "testuser",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
            platform_url: "https://api.dev.tailor.tech",
          },
        },
        current_user: null,
      });

      const result = await loadAccessToken({ profile: "dev" });

      expect(result).toBe(validToken);
      const updatedConfig = await readPlatformConfig();
      expect(updatedConfig.users["https://api.dev.tailor.tech|testuser"]).toBeUndefined();
    });

    test("does not fall back to an unscoped token for a profile platform URL without matching env", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          dev: {
            user: "testuser",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
            platform_url: "https://api.dev.tailor.tech",
          },
        },
        current_user: null,
      });

      await expect(loadAccessToken({ profile: "dev" })).rejects.toThrow(
        'User "testuser" not found',
      );
    });

    test("lets a caller wait until a refresh has stored its new token", async () => {
      vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
      const pastDate = new Date(Date.now() - 3600 * 1000).toISOString();
      let release: (response: unknown) => void = () => {};
      clientMocks.refreshToken.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: "old-token",
            refresh_token: "old-refresh",
            token_expires_at: pastDate,
            storage: "file",
          },
        },
        profiles: {},
        current_user: "testuser",
      });
      const loading = loadAccessToken();
      await vi.waitFor(() =>
        expect(clientMocks.refreshToken).toHaveBeenCalledWith(
          expect.objectContaining({ refreshToken: "old-refresh" }),
        ),
      );
      let settled = false;
      const waiting = settleCredentialRefreshes().then(() => {
        settled = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      const settledWhileRefreshing = settled;
      release({
        accessToken: "refreshed-token",
        refreshToken: "refreshed-refresh",
        expiresAt: Date.now() + 3600 * 1000,
      });
      await waiting;

      expect([settledWhileRefreshing, settled, await loading]).toEqual([
        false,
        true,
        "refreshed-token",
      ]);
      expect(keyringPasswords.get("tailor-platform-cli:https://api.dev.tailor.tech|testuser")).toBe(
        JSON.stringify({ accessToken: "refreshed-token", refreshToken: "refreshed-refresh" }),
      );
    });

    test("has nothing to wait for when no refresh is running", async () => {
      await expect(settleCredentialRefreshes()).resolves.toBeUndefined();
    });

    test("removes a legacy unscoped token after refreshing it into a scoped platform key", async () => {
      vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
      const pastDate = new Date(Date.now() - 3600 * 1000).toISOString();
      const refreshedExpiresAt = Date.now() + 3600 * 1000;
      clientMocks.refreshToken.mockResolvedValueOnce({
        accessToken: "refreshed-token",
        refreshToken: "refreshed-refresh",
        expiresAt: refreshedExpiresAt,
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: "legacy-token",
            refresh_token: "legacy-refresh",
            token_expires_at: pastDate,
            storage: "file",
          },
        },
        profiles: {},
        current_user: "testuser",
      });

      const result = await loadAccessToken();

      expect(result).toBe("refreshed-token");
      const updatedConfig = await readPlatformConfig();
      expect(updatedConfig.users.testuser).toBeUndefined();
      expect(updatedConfig.users["https://api.dev.tailor.tech|testuser"]).toMatchObject({
        storage: "keyring",
        token_expires_at: new Date(refreshedExpiresAt).toISOString(),
      });
      expect(keyringPasswords.get("tailor-platform-cli:https://api.dev.tailor.tech|testuser")).toBe(
        JSON.stringify({ accessToken: "refreshed-token", refreshToken: "refreshed-refresh" }),
      );
    });

    test("carries a legacy unscoped user's other keys over to its scoped platform key", async () => {
      vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
      const pastDate = new Date(Date.now() - 3600 * 1000).toISOString();
      const refreshedExpiresAt = Date.now() + 3600 * 1000;
      clientMocks.refreshToken.mockResolvedValueOnce({
        accessToken: "refreshed-token",
        refreshToken: "refreshed-refresh",
        expiresAt: refreshedExpiresAt,
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: "legacy-token",
            refresh_token: "legacy-refresh",
            token_expires_at: pastDate,
            storage: "file",
            default_folder_id: "folder",
          },
        },
        profiles: {},
        current_user: "testuser",
      });

      await loadAccessToken();

      const updatedConfig = await readPlatformConfig();
      expect(updatedConfig.users["https://api.dev.tailor.tech|testuser"]).toEqual({
        storage: "keyring",
        token_expires_at: new Date(refreshedExpiresAt).toISOString(),
        default_folder_id: "folder",
      });
    });

    test("does not carry a default-platform user's keys over to another platform's user with the same email", async () => {
      clientMocks.refreshToken.mockResolvedValueOnce({
        accessToken: "refreshed-token",
        refreshToken: "refreshed-refresh",
        expiresAt: Date.now() + 3600 * 1000,
      });
      clientMocks.fetchUserInfo.mockResolvedValueOnce({
        sub: "dev-user-sub",
        email: "user@example.com",
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "user@example.com": {
            access_token: validToken,
            token_expires_at: futureDate,
            storage: "file",
            default_folder_id: "default-folder",
          },
          "https://api.dev.tailor.tech|user@example.com": {
            access_token: "expired-token",
            refresh_token: "refresh",
            token_expires_at: pastDate,
            storage: "file",
          },
        },
        profiles: {
          dev: {
            user: "user@example.com",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
            platform_url: "https://api.dev.tailor.tech",
          },
        },
        current_user: null,
      });

      await loadAccessToken({ profile: "dev" });

      const updatedConfig = await readPlatformConfig();
      expect(updatedConfig.users["https://api.dev.tailor.tech|dev-user-sub"]).not.toHaveProperty(
        "default_folder_id",
      );
    });

    test("keeps the profile platform user's own keys over a default-platform user with the same email", async () => {
      clientMocks.refreshToken.mockResolvedValueOnce({
        accessToken: "refreshed-token",
        refreshToken: "refreshed-refresh",
        expiresAt: Date.now() + 3600 * 1000,
      });
      clientMocks.fetchUserInfo.mockResolvedValueOnce({
        sub: "dev-user-sub",
        email: "user@example.com",
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "user@example.com": {
            access_token: validToken,
            token_expires_at: futureDate,
            storage: "file",
            default_folder_id: "default-folder",
          },
          "https://api.dev.tailor.tech|user@example.com": {
            access_token: "expired-token",
            refresh_token: "refresh",
            token_expires_at: pastDate,
            storage: "file",
            default_folder_id: "dev-folder",
          },
        },
        profiles: {
          dev: {
            user: "user@example.com",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
            platform_url: "https://api.dev.tailor.tech",
          },
        },
        current_user: null,
      });

      await loadAccessToken({ profile: "dev" });

      const updatedConfig = await readPlatformConfig();
      expect(updatedConfig.users["https://api.dev.tailor.tech|dev-user-sub"]).toMatchObject({
        default_folder_id: "dev-folder",
      });
    });
  });

  describe("env.TAILOR_PLATFORM_PROFILE", () => {
    test("returns token from env profile", async () => {
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", "envprofile");
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          testuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          envprofile: { user: "testuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
        },
        current_user: null,
      });
      const result = await loadAccessToken();
      expect(result).toBe(validToken);
    });

    test("opts.profile takes precedence over env profile", async () => {
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", "envprofile");
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          envuser: {
            access_token: otherToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
          optsuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {
          envprofile: { user: "envuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
          optsprofile: { user: "optsuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
        },
        current_user: null,
      });
      const result = await loadAccessToken({ profile: "optsprofile" });
      expect(result).toBe(validToken);
    });
  });

  describe("config.current_user", () => {
    test("returns token from current_user when no env or profile", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          currentuser: {
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            storage: "file",
          },
        },
        profiles: {},
        current_user: "currentuser",
      });
      const result = await loadAccessToken();
      expect(result).toBe(validToken);
    });

    test("fetchLatestToken resolves a subject-keyed user by email metadata", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "platform-user-sub": {
            storage: "file",
            access_token: validToken,
            refresh_token: "refresh",
            token_expires_at: futureDate,
            email: "user@example.com",
          },
        },
        profiles: {},
        current_user: "platform-user-sub",
      });

      const config = await readPlatformConfig();
      await expect(fetchLatestToken(config, "user@example.com")).resolves.toEqual({
        accessToken: validToken,
        user: "platform-user-sub",
      });
    });

    test("refreshes a legacy email-key user into a subject-key V3 config", async () => {
      clientMocks.refreshToken.mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresAt: Date.now() + 3600 * 1000,
      });
      clientMocks.fetchUserInfo.mockResolvedValue({
        sub: "platform-user-sub",
        email: "legacy@example.com",
      });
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
        profiles: {
          default: {
            user: "legacy@example.com",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
          },
        },
        current_user: "legacy@example.com",
      });

      const token = await loadAccessToken();
      const config = await readPlatformConfig();

      expect(token).toBe("new-access-token");
      expect(clientMocks.fetchUserInfo).toHaveBeenCalledWith("new-access-token", undefined);
      expect(config.version).toBe(3);
      expect(config.users["legacy@example.com"]).toBeUndefined();
      expect(config.users["platform-user-sub"]).toMatchObject({
        storage: "keyring",
        email: "legacy@example.com",
      });
      expect(keyringPasswords.get("tailor-platform-cli:platform-user-sub")).toBe(
        JSON.stringify({ accessToken: "new-access-token", refreshToken: "new-refresh-token" }),
      );
      expect(config.current_user).toBe("platform-user-sub");
      expect(config.profiles.default?.user).toBe("platform-user-sub");
    });

    test("carries a legacy email-key user's other keys over to its subject key", async () => {
      clientMocks.refreshToken.mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresAt: Date.now() + 3600 * 1000,
      });
      clientMocks.fetchUserInfo.mockResolvedValue({
        sub: "platform-user-sub",
        email: "legacy@example.com",
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "legacy@example.com": {
            access_token: "expired-access-token",
            refresh_token: "refresh",
            token_expires_at: pastDate,
            storage: "file",
            default_folder_id: "folder",
          },
        },
        profiles: {},
        current_user: "legacy@example.com",
      });

      await loadAccessToken();
      const config = await readPlatformConfig();

      expect(config.users["legacy@example.com"]).toBeUndefined();
      expect(config.users["platform-user-sub"]).toEqual({
        storage: "keyring",
        token_expires_at: expect.any(String),
        email: "legacy@example.com",
        default_folder_id: "folder",
      });
    });

    test.each([
      { run: "a tailor command", argsApplied: true, info: 1 },
      { run: "a programmatic call", argsApplied: false, info: 0 },
    ])("says that refresh updated the stored user email in $run", async ({ argsApplied, info }) => {
      commandRun.argsApplied = argsApplied;
      clientMocks.refreshToken.mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresAt: Date.now() + 3600 * 1000,
      });
      clientMocks.fetchUserInfo.mockResolvedValue({
        sub: "platform-user-sub",
        email: "new@example.com",
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "platform-user-sub": {
            access_token: "expired-access-token",
            refresh_token: "refresh",
            token_expires_at: pastDate,
            storage: "file",
            email: "old@example.com",
          },
        },
        profiles: {},
        current_user: "platform-user-sub",
      });

      const config = await readPlatformConfig();
      using infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

      await fetchLatestToken(config, "platform-user-sub");

      expect(
        infoSpy.mock.calls.filter(
          ([message]) =>
            message === 'Updated local user email from "old@example.com" to "new@example.com".',
        ),
      ).toHaveLength(info);
      expect(config.users["platform-user-sub"]?.email).toBe("new@example.com");
    });

    test("preserves the previous refresh token when the refresh response omits rotation", async () => {
      clientMocks.refreshToken.mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: null,
        expiresAt: Date.now() + 3600 * 1000,
      });
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "platform-user-sub": {
            access_token: "expired-access-token",
            refresh_token: "original-refresh-token",
            token_expires_at: pastDate,
            storage: "file",
          },
        },
        profiles: {},
        current_user: "platform-user-sub",
      });

      const config = await readPlatformConfig();
      await fetchLatestToken(config, "platform-user-sub");

      expect(keyringPasswords.get("tailor-platform-cli:platform-user-sub")).toBe(
        JSON.stringify({
          accessToken: "new-access-token",
          refreshToken: "original-refresh-token",
        }),
      );
    });

    test("preserves the previous refresh token on the config-file storage path too", async () => {
      clientMocks.refreshToken.mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: null,
        expiresAt: Date.now() + 3600 * 1000,
      });
      keyringSetPasswordFailure.error = new Error("keyring denied");
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "platform-user-sub": {
            access_token: "expired-access-token",
            refresh_token: "original-refresh-token",
            token_expires_at: pastDate,
            storage: "file",
          },
        },
        profiles: {},
        current_user: "platform-user-sub",
      });

      const config = await readPlatformConfig();
      await fetchLatestToken(config, "platform-user-sub");

      expect(config.users["platform-user-sub"]).toMatchObject({
        storage: "file",
        access_token: "new-access-token",
        refresh_token: "original-refresh-token",
      });
    });

    test("keeps the legacy email key when subject resolution fails on refresh", async () => {
      clientMocks.refreshToken.mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresAt: Date.now() + 3600 * 1000,
      });
      clientMocks.fetchUserInfo.mockRejectedValue(new Error("network down"));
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
        profiles: {
          default: {
            user: "legacy@example.com",
            workspace_id: "12345678-1234-4abc-8def-123456789012",
          },
        },
        current_user: "legacy@example.com",
      });

      const token = await loadAccessToken();
      const config = await readPlatformConfig();

      expect(token).toBe("new-access-token");
      expect(clientMocks.fetchUserInfo).toHaveBeenCalledWith("new-access-token", undefined);
      expect(config.users["platform-user-sub"]).toBeUndefined();
      expect(config.users["legacy@example.com"]).toMatchObject({
        storage: "keyring",
      });
      expect(keyringPasswords.get("tailor-platform-cli:legacy@example.com")).toBe(
        JSON.stringify({ accessToken: "new-access-token", refreshToken: "new-refresh-token" }),
      );
      expect(config.current_user).toBe("legacy@example.com");
      expect(config.profiles.default?.user).toBe("legacy@example.com");
    });
  });

  describe("token refresh shared with other processes", () => {
    let lockPath: string;

    beforeEach(() => {
      lockPath = path.join(configDir, "config.yaml.lock");
    });

    const inOneMinute = () => new Date(Date.now() + 60 * 1000).toISOString();

    type WriteFileUserEntry = {
      access_token: string;
      refresh_token?: string;
      token_expires_at: string;
    };

    function writeFileUser(entry: WriteFileUserEntry) {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: { "platform-user-sub": { storage: "file", ...entry } },
        profiles: {},
        current_user: "platform-user-sub",
      });
    }

    function rotateRefreshTokens(initialRefreshToken: string) {
      let current = initialRefreshToken;
      let issued = 0;
      clientMocks.refreshToken.mockImplementation(
        async ({ refreshToken }: { refreshToken: string }) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (refreshToken !== current) throw new Error("invalid_grant");
          issued++;
          current = `refresh-${issued}`;
          return {
            accessToken: `access-${issued}`,
            refreshToken: current,
            expiresAt: Date.now() + 3600 * 1000,
          };
        },
      );
    }

    test("refreshes a token that expires within five minutes", async () => {
      writeFileUser({
        access_token: "expiring-access",
        refresh_token: "refresh-0",
        token_expires_at: inOneMinute(),
      });
      rotateRefreshTokens("refresh-0");

      await expect(loadAccessToken()).resolves.toBe("access-1");
    });

    test("keeps a token that expires within five minutes when the refresh fails", async () => {
      writeFileUser({
        access_token: "expiring-access",
        refresh_token: "refresh-0",
        token_expires_at: inOneMinute(),
      });
      clientMocks.refreshToken.mockRejectedValue(new Error("network down"));

      await expect(loadAccessToken()).resolves.toBe("expiring-access");
    });

    test("does not fall back to a token with seconds left when the refresh fails", async () => {
      writeFileUser({
        access_token: "expiring-access",
        refresh_token: "refresh-0",
        token_expires_at: new Date(Date.now() + 5_000).toISOString(),
      });
      clientMocks.refreshToken.mockRejectedValue(new Error("network down"));

      await expect(loadAccessToken()).rejects.toMatchObject({
        code: "AUTH_TOKEN_REFRESH_FAILED",
      });
    });

    test("does not refresh early without a refresh token", async () => {
      writeFileUser({ access_token: "expiring-access", token_expires_at: inOneMinute() });

      await expect(loadAccessToken()).resolves.toBe("expiring-access");
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test("uses a token another process stored after this one read the config", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      const config = await readPlatformConfig();
      writeFileUser({
        access_token: "fresh-access",
        refresh_token: "refresh-9",
        token_expires_at: futureDate,
      });

      await expect(fetchLatestToken(config, "platform-user-sub")).resolves.toEqual({
        accessToken: "fresh-access",
        user: "platform-user-sub",
      });
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
      expect(config.users["platform-user-sub"]).toMatchObject({ access_token: "fresh-access" });
    });

    test("refreshes once when several callers find the token expired", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      rotateRefreshTokens("refresh-0");

      const tokens = await Promise.all([loadAccessToken(), loadAccessToken(), loadAccessToken()]);

      expect(tokens).toEqual(["access-1", "access-1", "access-1"]);
      expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1);
    });

    test("waits for a process holding the config lock and uses the token it stored", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      writeHeldConfigLock(lockPath);
      setTimeout(() => {
        writeFileUser({
          access_token: "fresh-access",
          refresh_token: "refresh-9",
          token_expires_at: futureDate,
        });
        fs.rmSync(lockPath);
      }, 100);

      await expect(loadAccessToken()).resolves.toBe("fresh-access");
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test("sends no refresh when the signal aborts while the token endpoint is looked up", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      rotateRefreshTokens("refresh-0");
      const controller = new AbortController();
      const reason = new Error("stop");
      clientMocks.getEndpoint.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        controller.abort(reason);
        return "https://api.example/oauth2/token";
      });

      await expect(loadAccessToken({ signal: controller.signal })).rejects.toBe(reason);
      await settleCredentialRefreshes();
      expect(clientMocks.getEndpoint).toHaveBeenCalledWith("tokenEndpoint");
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test("reports a failed token endpoint lookup as a failed refresh", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      const lookupFailure = new Error("fetch failed");
      clientMocks.getEndpoint.mockRejectedValueOnce(lookupFailure);
      clientMocks.refreshToken.mockRejectedValueOnce(lookupFailure);

      await expect(loadAccessToken()).rejects.toMatchObject({ code: "AUTH_TOKEN_REFRESH_FAILED" });
    });

    test("sends no refresh for a signal that already aborted, when no process holds the config lock", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      rotateRefreshTokens("refresh-0");
      const reason = new Error("stop");

      await expect(loadAccessToken({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
      await settleCredentialRefreshes();
      expect(clientMocks.getEndpoint).not.toHaveBeenCalled();
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test("stops waiting for a process holding the config lock when the signal aborts, refreshing nothing", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      const heldLock = lockPath;
      writeHeldConfigLock(heldLock);
      const controller = new AbortController();
      const reason = new Error("stop");
      setTimeout(() => controller.abort(reason), 50);
      const release = setTimeout(() => fs.rmSync(heldLock, { force: true }), 400);
      onTestFinished(() => clearTimeout(release));
      rotateRefreshTokens("refresh-0");

      await expect(loadAccessToken({ signal: controller.signal })).rejects.toBe(reason);
      await expect(
        Promise.race([
          settleCredentialRefreshes().then(() => "settled"),
          new Promise((resolve) => setTimeout(() => resolve("still waiting for the lock"), 150)),
        ]),
      ).resolves.toBe("settled");
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test("stops the caller once the refresh is sent, and still stores the refreshed token for settleCredentialRefreshes()", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      let respond: () => void = () => {};
      clientMocks.refreshToken.mockImplementation(
        () =>
          new Promise((resolve) => {
            respond = () =>
              resolve({
                accessToken: "access-1",
                refreshToken: "refresh-1",
                expiresAt: Date.now() + 3600 * 1000,
              });
          }),
      );
      const controller = new AbortController();
      const reason = new Error("stop");

      const loading = loadAccessToken({ signal: controller.signal });
      await vi.waitFor(() => expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1));
      controller.abort(reason);
      await expect(loading).rejects.toBe(reason);

      const settleController = new AbortController();
      settleController.abort(reason);
      await expect(settleCredentialRefreshes({ signal: settleController.signal })).rejects.toBe(
        reason,
      );
      respond();
      await settleCredentialRefreshes();
      await expect(loadAccessToken()).resolves.toBe("access-1");
      expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1);
    });

    test("keeps a token that expires within five minutes while another process holds the lock", async () => {
      writeFileUser({
        access_token: "expiring-access",
        refresh_token: "refresh-0",
        token_expires_at: inOneMinute(),
      });
      writeHeldConfigLock(lockPath);

      await expect(loadAccessToken()).resolves.toBe("expiring-access");
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test("waits for the lock again when the current token expires while waiting for it", async () => {
      writeFileUser({
        access_token: "expiring-access",
        refresh_token: "refresh-0",
        token_expires_at: new Date(Date.now() + 11_000).toISOString(),
      });
      writeHeldConfigLock(lockPath);
      setTimeout(() => {
        writeFileUser({
          access_token: "fresh-access",
          refresh_token: "refresh-9",
          token_expires_at: futureDate,
        });
        fs.rmSync(lockPath);
      }, 2500);

      await expect(loadAccessToken()).resolves.toBe("fresh-access");
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    });

    test.each([
      {
        type: "keyringUnavailable",
        breakKeyring: () => {
          keyringModuleFailure.error = new Error("no keyring");
        },
        printed: "System keyring is not available",
      },
      {
        type: "keyringStoreFailed",
        breakKeyring: () => {
          keyringSetPasswordFailure.error = new Error("keyring denied");
        },
        printed: "System keyring failed to store credentials",
      },
    ])(
      "returns $type to the call that stored the refreshed tokens in the config file",
      async ({ type, breakKeyring, printed }) => {
        breakKeyring();
        writePlatformConfig({
          version: 3,
          min_sdk_version: "2.0.0",
          users: {
            "platform-user-sub": {
              storage: "file",
              access_token: "expired-access",
              refresh_token: "refresh-0",
              token_expires_at: pastDate,
              email: "user@example.com",
            },
          },
          profiles: {},
          current_user: "platform-user-sub",
        });
        rotateRefreshTokens("refresh-0");
        clientMocks.fetchUserInfo.mockResolvedValue({
          sub: "platform-user-sub",
          email: "user@example.com",
        });
        using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

        const { value, warnings } = await collectWarnings(() => loadAccessToken());

        expect(value).toBe("access-1");
        expect(warnings).toEqual([expect.objectContaining({ type })]);
        expect(
          warnSpy.mock.calls.filter(([message]) => String(message).includes(printed)),
        ).toHaveLength(1);
      },
    );

    test("warns once about a keyring that rejects the refreshed tokens", async () => {
      keyringSetPasswordFailure.error = new Error("keyring denied");
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "platform-user-sub": {
            storage: "file",
            access_token: "expired-access",
            refresh_token: "refresh-0",
            token_expires_at: pastDate,
            email: "user@example.com",
          },
        },
        profiles: {},
        current_user: "platform-user-sub",
      });
      rotateRefreshTokens("refresh-0");
      clientMocks.fetchUserInfo.mockResolvedValue({
        sub: "platform-user-sub",
        email: "user@example.com",
      });
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

      await expect(loadAccessToken()).resolves.toBe("access-1");
      expect(
        warnSpy.mock.calls.filter(([message]) => String(message).includes("System keyring failed")),
      ).toHaveLength(1);
    });

    test("stores the refreshed tokens before looking up the user", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "legacy@example.com": {
            storage: "file",
            access_token: "expired-access",
            refresh_token: "refresh-0",
            token_expires_at: pastDate,
          },
        },
        profiles: {},
        current_user: "legacy@example.com",
      });
      rotateRefreshTokens("refresh-0");
      let storedDuringLookup: string | undefined;
      let entryDuringLookup: unknown;
      clientMocks.fetchUserInfo.mockImplementation(async () => {
        storedDuringLookup = keyringPasswords.get("tailor-platform-cli:legacy@example.com");
        entryDuringLookup = (await readPlatformConfig()).users["legacy@example.com"];
        return { sub: "platform-user-sub", email: "legacy@example.com" };
      });

      await expect(loadAccessToken()).resolves.toBe("access-1");
      expect(storedDuringLookup).toBe(
        JSON.stringify({ accessToken: "access-1", refreshToken: "refresh-1" }),
      );
      expect(entryDuringLookup).toMatchObject({ storage: "keyring" });
      expect((await readPlatformConfig()).current_user).toBe("platform-user-sub");
    });

    test("does not restore a user another process removed", async () => {
      writeFileUser({
        access_token: "expired-access",
        refresh_token: "refresh-0",
        token_expires_at: pastDate,
      });
      const config = await readPlatformConfig();
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {},
        profiles: {},
        current_user: null,
      });

      await expect(fetchLatestToken(config, "platform-user-sub")).rejects.toMatchObject({
        code: "AUTH_USER_NOT_FOUND",
      });
      expect(clientMocks.refreshToken).not.toHaveBeenCalled();
      expect((await readPlatformConfig()).users["platform-user-sub"]).toBeUndefined();
    });

    describe("renewing the token of a long-running command", () => {
      const minutes = (count: number) => count * 60 * 1000;

      afterEach(() => {
        vi.useRealTimers();
      });

      async function startSource() {
        writeFileUser({
          access_token: "issued",
          refresh_token: "refresh-0",
          token_expires_at: new Date(Date.now() + minutes(60)).toISOString(),
        });
        const source = findAccessTokenSource(await loadAccessToken());
        if (!source) throw new Error("no token source registered");
        return source;
      }

      function advance(ms: number) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + ms);
      }

      test.each([
        {
          login: "an environment token",
          setup: () => vi.stubEnv("TAILOR_PLATFORM_TOKEN", "env-token"),
        },
        {
          login: "a stored user without a refresh token",
          setup: () =>
            writeFileUser({ access_token: "stored-token", token_expires_at: futureDate }),
        },
      ])("gives $login no source", async ({ setup }) => {
        setup();

        expect(findAccessTokenSource(await loadAccessToken())).toBeUndefined();
      });

      test("keeps the issued token until it expires within five minutes, then renews it", async () => {
        const source = await startSource();
        rotateRefreshTokens("refresh-0");

        advance(minutes(50));
        await expect(source.current()).resolves.toBe("issued");
        advance(minutes(6));
        await expect(source.current()).resolves.toBe("access-1");
        expect(findAccessTokenSource("access-1")).toBe(source);
      });

      test("keeps the issued token when the renewal fails because the login was removed", async () => {
        const source = await startSource();
        writePlatformConfig({
          version: 3,
          min_sdk_version: "2.0.0",
          users: {},
          profiles: {},
          current_user: null,
        });

        advance(minutes(56));

        await expect(source.current()).resolves.toBe("issued");
      });

      test("keeps the issued token and waits 30 seconds after a failed renewal", async () => {
        const source = await startSource();
        clientMocks.refreshToken.mockRejectedValue(new Error("network down"));

        advance(minutes(56));
        await expect(source.current()).resolves.toBe("issued");
        await expect(source.current()).resolves.toBe("issued");
        expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1);
        advance(31 * 1000);
        await source.current();
        expect(clientMocks.refreshToken).toHaveBeenCalledTimes(2);
      });

      test("lets other requests use the issued token while one renews it", async () => {
        const source = await startSource();
        rotateRefreshTokens("refresh-0");

        advance(minutes(56));
        const tokens = await Promise.all([source.current(), source.current()]);

        expect(tokens).toEqual(["access-1", "issued"]);
      });

      test("fails once the issued token expired and cannot be renewed", async () => {
        const source = await startSource();
        clientMocks.refreshToken.mockRejectedValue(new Error("network down"));

        advance(minutes(61));

        await expect(source.current()).rejects.toMatchObject({
          code: "AUTH_TOKEN_REFRESH_FAILED",
        });
      });

      test("keeps renewing the user it started with after the current user changes", async () => {
        const source = await startSource();
        const config = await readPlatformConfig();
        config.users["other-user-sub"] = {
          storage: "file",
          access_token: "other-access",
          refresh_token: "other-refresh",
          token_expires_at: pastDate,
        };
        config.current_user = "other-user-sub";
        writePlatformConfig(config);
        rotateRefreshTokens("refresh-0");

        advance(minutes(56));

        await expect(source.current()).resolves.toBe("access-1");
      });

      test("replaces a rejected token with one another process stored", async () => {
        const source = await startSource();
        writeFileUser({
          access_token: "fresh-access",
          refresh_token: "refresh-9",
          token_expires_at: futureDate,
        });

        await expect(source.replaceRejected("issued")).resolves.toBe("fresh-access");
        expect(clientMocks.refreshToken).not.toHaveBeenCalled();
      });

      test("refreshes a rejected token, but not again within a minute", async () => {
        const source = await startSource();
        rotateRefreshTokens("refresh-0");

        await expect(source.replaceRejected("issued")).resolves.toBe("access-1");
        await expect(source.replaceRejected("access-1")).resolves.toBeUndefined();
        expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1);
      });

      test("does not retry a failed refresh of a rejected token within a minute", async () => {
        const source = await startSource();
        clientMocks.refreshToken.mockRejectedValue(new Error("network down"));

        await expect(source.replaceRejected("issued")).resolves.toBeUndefined();
        await expect(source.replaceRejected("issued")).resolves.toBeUndefined();
        expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1);
      });

      test("waits for a renewal in progress instead of refreshing the rejected token again", async () => {
        const source = await startSource();
        rotateRefreshTokens("refresh-0");

        advance(minutes(56));
        const tokens = await Promise.all([source.current(), source.replaceRejected("issued")]);

        expect(tokens).toEqual(["access-1", "access-1"]);
        expect(clientMocks.refreshToken).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("error case: no token source", () => {
    test.each([
      { reason: "expired", refreshToken: undefined, expectedCode: "AUTH_TOKEN_EXPIRED" },
      {
        reason: "refresh failed",
        refreshToken: "refresh-sentinel",
        expectedCode: "AUTH_TOKEN_REFRESH_FAILED",
      },
    ])(
      "keeps the selected profile and env files in diagnostics when $reason",
      async ({ refreshToken, expectedCode }) => {
        using _argv = tailorArgv(["-e", ".env", "workspace", "list"]);
        writePlatformConfig({
          version: 3,
          min_sdk_version: "2.0.0",
          users: {
            user: {
              storage: "file",
              access_token: "token-sentinel",
              refresh_token: refreshToken,
              token_expires_at: "2000-01-01T00:00:00.000Z",
            },
          },
          profiles: {
            selected: { user: "user", workspace_id: "12345678-1234-4abc-8def-123456789012" },
          },
          current_user: "user",
        });
        clientMocks.refreshToken.mockRejectedValue(
          new Error("transport failure with refresh-sentinel"),
        );
        const error = await loadAccessToken({ profile: "selected" }).catch(
          (error: unknown) => error,
        );
        expect(errorToJson(error).error).toMatchObject({
          code: expectedCode,
          next: {
            command: "tailor",
            args: ["login", `--env-file=${path.resolve(".env")}`, "--profile=selected", "--help"],
          },
          suggestion: expect.stringContaining("original login method"),
          context: { profile: "selected" },
        });
        expect(JSON.stringify(errorToJson(error))).not.toContain("sentinel");
      },
    );

    test("throws error when no token source is available", async () => {
      await expect(loadAccessToken()).rejects.toThrow("Tailor Platform token not found");
      const error = await loadAccessToken().catch((error: unknown) => error);
      expect(errorToJson(error).error).toMatchObject({
        code: "AUTH_TOKEN_NOT_FOUND",
        next: { command: "tailor", args: ["login"] },
      });
    });

    test("reports an empty TAILOR_PLATFORM_PROFILE as no profile", async () => {
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", "");
      const error = await loadAccessToken().catch((error: unknown) => error);
      expect(errorToJson(error).error).toMatchObject({
        code: "AUTH_TOKEN_NOT_FOUND",
        context: { profile: null },
      });
    });
  });
});

describe("unknown profile", () => {
  beforeEach(() => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
  });

  test.each([
    { name: "loadAuthStatus", load: () => loadAuthStatus({ profile: "nonexistent" }) },
    {
      name: "loadPlatformClientConfig",
      load: () => loadPlatformClientConfig({ profile: "nonexistent" }),
    },
  ])("$name reports PROFILE_NOT_FOUND", async ({ load }) => {
    await expect(load()).rejects.toMatchObject(unknownProfileError);
  });
});

describe("loadConsoleBaseUrl", () => {
  beforeEach(() => {
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_URL", undefined);
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", undefined);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("returns console_url from the selected profile", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        dev: {
          user: "u@example.com",
          workspace_id: "12345678-1234-4abc-8def-123456789012",
          platform_url: "https://api.dev.tailor.tech",
          console_url: "https://console.dev.tailor.tech",
        },
      },
      current_user: null,
    });

    await expect(loadConsoleBaseUrl({ profile: "dev" })).resolves.toBe(
      "https://console.dev.tailor.tech",
    );
  });

  test("falls back to the default console URL when missing profiles are allowed and config is unreadable", async () => {
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "missing");
    writeFuturePlatformConfig();

    await expect(loadConsoleBaseUrl({ allowMissingProfile: true })).resolves.toBe(
      "https://console.tailor.tech",
    );
  });
});

describe("platformConfigFromProfile", () => {
  test("returns undefined when the profile has no platform settings", () => {
    expect(platformConfigFromProfile({})).toBeUndefined();
  });

  test("returns the profile platform settings that are set", () => {
    expect(
      platformConfigFromProfile({
        platform_url: "https://api.dev.tailor.tech",
        oauth2_client_id: "dev-client",
        console_url: "https://console.dev.tailor.tech",
      }),
    ).toEqual({
      platformUrl: "https://api.dev.tailor.tech",
      oauth2ClientId: "dev-client",
      consoleUrl: "https://console.dev.tailor.tech",
    });
  });
});

describe("profile readonly field", () => {
  beforeEach(() => {
    resetKeyringState();
  });

  test("round-trips readonly: true through write/read", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        ro: {
          user: "u@example.com",
          workspace_id: "12345678-1234-4abc-8def-123456789012",
          readonly: true,
        },
        rw: { user: "u@example.com", workspace_id: "12345678-1234-4abc-8def-123456789012" },
      },
      current_user: null,
    });
    const { readPlatformConfig } = await import("./context");
    const config = await readPlatformConfig();
    expect(config.profiles.ro?.readonly).toBe(true);
    expect(config.profiles.rw?.readonly).toBeUndefined();
  });
});

describe("newer config version notice", () => {
  test("warns once per process however often the config is read", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      latest_version: 4,
      latest_min_sdk_version: "999.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const first = await collectWarnings(() => readPlatformConfig());
    const second = await collectWarnings(() => readPlatformConfig());

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect([first.warnings, second.warnings]).toEqual([
      [
        {
          type: "newerConfigVersionAvailable",
          message: "A newer config version (4) is available.",
          suggestion: "Update your SDK to >= 999.0.0: pnpm update @tailor-platform/sdk",
          context: { latestVersion: 4, latestMinSdkVersion: "999.0.0" },
        },
      ],
      [expect.objectContaining({ type: "newerConfigVersionAvailable" })],
    ]);
  });
});

describe("missing user config directory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("codes a platform config read with no user config directory", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("HOME", "");

    await expect(readPlatformConfig()).rejects.toMatchObject({
      code: "USER_CONFIG_DIRECTORY_NOT_FOUND",
    });
  });
});

describe("unreadable platform config", () => {
  let configPath: string;

  beforeEach(() => {
    configPath = path.join(configDir, "config.yaml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
  });

  test("names the SDK version a newer config needs", async () => {
    writeFuturePlatformConfig();

    await expect(readPlatformConfig()).rejects.toMatchObject({
      code: "PLATFORM_CONFIG_VERSION_UNSUPPORTED",
      message: expect.stringMatching(/^Config file uses version 999, .*version \d+\.$/),
      suggestion: "Update your SDK to >= 999.0.0: pnpm update @tailor-platform/sdk",
      context: { version: 999, minSdkVersion: "999.0.0" },
    });
  });

  test("locates a config no known version parses at its file", async () => {
    fs.writeFileSync(configPath, "version: 1\nusers: nope\n");

    const error = await readPlatformConfig().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "PLATFORM_CONFIG_INVALID",
      message: "Failed to parse config file.",
    });
    expect(getErrorDiagnostics(error as Error).location).toEqual({ file: configPath });
  });

  test("locates a config that is not valid YAML at its line and column", async () => {
    fs.writeFileSync(configPath, invalidYAMLPlatformConfig);

    const error = await readPlatformConfig().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "PLATFORM_CONFIG_INVALID",
      message: "Failed to parse config file.",
      details: "Invalid YAML at line 6, column 4.",
    });
    expect(JSON.stringify(errorToJson(error as Error))).not.toContain(storedTokenMarker);
    expect((error as { context?: unknown }).context).toEqual({
      file: configPath,
      line: 6,
      column: 4,
    });
    expect(getErrorDiagnostics(error as Error).location).toEqual({ file: configPath, line: 6 });
  });

  test("codes an empty config as invalid YAML", async () => {
    fs.writeFileSync(configPath, "");

    const error = await readPlatformConfig().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "PLATFORM_CONFIG_INVALID",
      message: "Failed to parse config file.",
      details: "Invalid YAML.",
    });
    expect((error as { context?: unknown }).context).toEqual({ file: configPath });
    expect(getErrorDiagnostics(error as Error).location).toEqual({ file: configPath });
  });
});

describe("initial platform config", () => {
  let configPath: string;
  let legacyHomeDir: string;
  let legacyConfigPath: string;

  beforeEach(() => {
    configPath = path.join(configDir, "config.yaml");
    legacyHomeDir = tempDirForTest("legacy-home-");
    legacyConfigPath = path.join(legacyHomeDir, ".tailorctl", "config");
    vi.resetModules();
    resetKeyringState();
    vi.stubEnv("HOME", legacyHomeDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("creates an empty latest-version config when the platform config is missing", async () => {
    const config = await readPlatformConfig();

    expect(config).toEqual({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });
    expect(parseYAML(fs.readFileSync(configPath, "utf-8"))).toEqual(config);
  });

  test("ignores legacy tailorctl config when the platform config is missing", async () => {
    fs.mkdirSync(path.dirname(legacyConfigPath), { recursive: true });
    fs.writeFileSync(
      legacyConfigPath,
      [
        "[global]",
        'context = "default"',
        "",
        "[default]",
        'username = "user@example.com"',
        'workspaceid = "12345678-1234-4abc-8def-123456789012"',
        'controlplaneaccesstoken = "legacy-access-token"',
        'controlplanerefreshtoken = "legacy-refresh-token"',
        'controlplanetokenexpiresat = "2099-01-01T00:00:00.000Z"',
        "",
      ].join("\n"),
    );

    const config = await readPlatformConfig();

    expect(config.users).toEqual({});
    expect(config.profiles).toEqual({});
    expect(config.current_user).toBeNull();
  });
});

describe("saveUserTokens", () => {
  const defaultOrganizationId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
  const defaultFolderId = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";
  const futureDate = new Date(Date.now() + 3600 * 1000).toISOString();
  const originalEnv = process.env;
  type PlatformConfig = Parameters<typeof saveUserTokens>[0];

  function createEmptyConfig(): PlatformConfig {
    return {
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    };
  }

  beforeEach(() => {
    vi.resetModules();
    resetKeyringState();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test("stores tokens in the OS keyring by default when available", async () => {
    const config = createEmptyConfig();
    using registerSecretSpy = vi.spyOn(logger, "registerSecret").mockImplementation(() => {});

    await saveUserTokens(
      config,
      "platform-user-sub",
      { accessToken: "access-token", refreshToken: "refresh-token" },
      futureDate,
      { email: "user@example.com" },
    );

    expect(config.users["platform-user-sub"]).toEqual({
      storage: "keyring",
      token_expires_at: futureDate,
      email: "user@example.com",
    });
    expect(keyringPasswords.get("tailor-platform-cli:platform-user-sub")).toBe(
      JSON.stringify({ accessToken: "access-token", refreshToken: "refresh-token" }),
    );
    expect(registerSecretSpy).toHaveBeenCalledWith("access-token");
    expect(registerSecretSpy).toHaveBeenCalledWith("refresh-token");
  });

  test("uses existing keyring credentials when keyring writes are denied", async () => {
    const config = createEmptyConfig();
    config.users["platform-user-sub"] = {
      storage: "keyring",
      token_expires_at: futureDate,
    };
    keyringPasswords.set(
      "tailor-platform-cli:platform-user-sub",
      JSON.stringify({ accessToken: "existing-access-token" }),
    );
    keyringSetPasswordFailure.error = new Error("keyring writes denied");

    await expect(fetchLatestToken(config, "platform-user-sub")).resolves.toEqual({
      accessToken: "existing-access-token",
      user: "platform-user-sub",
    });
  });

  test("explains missing keyring credentials and how to recover in the current environment", async () => {
    const config = createEmptyConfig();
    const userEntry = {
      storage: "keyring" as const,
      token_expires_at: futureDate,
    };
    config.users["platform-user-sub"] = userEntry;

    const error = await fetchLatestToken(config, "platform-user-sub").catch(
      (error: unknown) => error,
    );
    expect(errorToJson(error).error).toMatchObject({
      code: "AUTH_TOKEN_NOT_FOUND",
      message: 'Credentials not found in OS keyring for "platform-user-sub".',
      suggestion: expect.stringMatching(
        /missing or inaccessible[\s\S]*sandbox[\s\S]*run 'tailor login' in this environment[\s\S]*TAILOR_PLATFORM_TOKEN/,
      ),
      next: { command: "tailor", args: ["login", "--help"] },
      context: { profile: null },
    });
    expect(config.users["platform-user-sub"]).toBe(userEntry);
  });

  test("points a profile's missing keyring credentials at a login for that profile", async () => {
    const config = createEmptyConfig();
    config.users["platform-user-sub"] = {
      storage: "keyring" as const,
      token_expires_at: futureDate,
    };

    const error = await loadStoredUserTokens(config, "platform-user-sub", {
      profile: "dev",
    }).catch((error: unknown) => error);

    expect(errorToJson(error).error).toMatchObject({
      code: "AUTH_TOKEN_NOT_FOUND",
      next: { command: "tailor", args: ["login", "--profile=dev", "--help"] },
      context: { profile: "dev" },
    });
  });

  test("reports keyring access failures with recovery instructions and preserves the saved user", async () => {
    const config = createEmptyConfig();
    const userEntry = {
      storage: "keyring" as const,
      token_expires_at: futureDate,
    };
    config.users["platform-user-sub"] = userEntry;
    const accessError = new Error("User interaction is not allowed.");
    keyringGetPassword.mockImplementation(() => {
      throw accessError;
    });

    await expect(fetchLatestToken(config, "platform-user-sub")).rejects.toMatchObject({
      code: "KEYRING_READ_FAILED",
      message: expect.stringContaining("User interaction is not allowed."),
      suggestion: expect.stringMatching(
        /run 'tailor login' in this environment[\s\S]*TAILOR_PLATFORM_TOKEN/,
      ),
      cause: accessError,
    });
    expect(config.users["platform-user-sub"]).toBe(userEntry);
  });

  test.each(["0", "false", "off"])(
    "ignores TAILOR_USE_KEYRING=%s and stores tokens in the OS keyring",
    async (value) => {
      process.env.TAILOR_USE_KEYRING = value;
      const config = createEmptyConfig();

      await saveUserTokens(
        config,
        "platform-user-sub",
        { accessToken: "access-token", refreshToken: "refresh-token" },
        futureDate,
      );

      expect(config.users["platform-user-sub"]).toEqual({
        storage: "keyring",
        token_expires_at: futureDate,
      });
      expect(keyringPasswords.get("tailor-platform-cli:platform-user-sub")).toBe(
        JSON.stringify({ accessToken: "access-token", refreshToken: "refresh-token" }),
      );
    },
  );

  test("falls back to the config file when keyring storage fails", async () => {
    const config = createEmptyConfig();

    expect(await isKeyringAvailable()).toBe(true);
    keyringSetPasswordFailure.error = new Error("keyring denied");
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await saveUserTokens(
      config,
      "platform-user-sub",
      { accessToken: "access-token", refreshToken: "refresh-token" },
      futureDate,
    );

    expect(config.users["platform-user-sub"]).toEqual({
      storage: "file",
      access_token: "access-token",
      refresh_token: "refresh-token",
      token_expires_at: futureDate,
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("keyring denied"));
  });

  test("keeps successfully saved credentials in the keyring without an additional read", async () => {
    const config = createEmptyConfig();
    keyringGetPassword.mockImplementation(() => {
      throw new Error("User denied the additional read.");
    });

    await saveUserTokens(
      config,
      "platform-user-sub",
      { accessToken: "new-access-token", refreshToken: "new-refresh-token" },
      futureDate,
    );
    writePlatformConfig(config);

    const savedConfig = await readPlatformConfig();
    expect(savedConfig.users["platform-user-sub"]).toEqual({
      storage: "keyring",
      token_expires_at: futureDate,
    });
    expect(keyringGetPassword).not.toHaveBeenCalled();
    expect(keyringPasswords.get("tailor-platform-cli:platform-user-sub")).toBe(
      JSON.stringify({ accessToken: "new-access-token", refreshToken: "new-refresh-token" }),
    );
  });

  test("deletes stale keyring tokens when falling back to the config file", async () => {
    const config = createEmptyConfig();
    config.users["platform-user-sub"] = {
      storage: "keyring",
      token_expires_at: futureDate,
    };
    keyringPasswords.set(
      "tailor-platform-cli:platform-user-sub",
      JSON.stringify({ accessToken: "stale-access-token", refreshToken: "stale-refresh-token" }),
    );

    expect(await isKeyringAvailable()).toBe(true);
    keyringSetPasswordFailure.error = new Error("keyring denied");
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await saveUserTokens(
      config,
      "platform-user-sub",
      { accessToken: "access-token", refreshToken: "refresh-token" },
      futureDate,
    );

    expect(config.users["platform-user-sub"]).toEqual({
      storage: "file",
      access_token: "access-token",
      refresh_token: "refresh-token",
      token_expires_at: futureDate,
    });
    expect(keyringPasswords.has("tailor-platform-cli:platform-user-sub")).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("keyring denied"));
  });

  test("keeps the user's other keys and drops its file tokens when moving it to the keyring", async () => {
    const config = createEmptyConfig();
    config.users["platform-user-sub"] = {
      storage: "file",
      access_token: "old-access-token",
      refresh_token: "old-refresh-token",
      token_expires_at: futureDate,
      email: "user@example.com",
      default_organization_id: defaultOrganizationId,
      default_folder_id: defaultFolderId,
    };

    await saveUserTokens(
      config,
      "platform-user-sub",
      { accessToken: "access-token", refreshToken: "refresh-token" },
      futureDate,
    );

    expect(config.users["platform-user-sub"]).toEqual({
      storage: "keyring",
      token_expires_at: futureDate,
      email: "user@example.com",
      default_organization_id: defaultOrganizationId,
      default_folder_id: defaultFolderId,
    });
  });

  test("keeps the user's other keys when falling back to the config file", async () => {
    const config = createEmptyConfig();
    config.users["platform-user-sub"] = {
      storage: "keyring",
      token_expires_at: futureDate,
      default_organization_id: defaultOrganizationId,
      default_folder_id: defaultFolderId,
    };
    keyringSetPasswordFailure.error = new Error("keyring denied");
    using _warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await saveUserTokens(
      config,
      "platform-user-sub",
      { accessToken: "access-token", refreshToken: "refresh-token" },
      futureDate,
    );

    expect(config.users["platform-user-sub"]).toEqual({
      storage: "file",
      access_token: "access-token",
      refresh_token: "refresh-token",
      token_expires_at: futureDate,
      default_organization_id: defaultOrganizationId,
      default_folder_id: defaultFolderId,
    });
  });
});

describe("V1 to V3 migration", () => {
  const futureDate = new Date(Date.now() + 3600 * 1000).toISOString();

  beforeEach(() => {
    resetKeyringState();
  });

  test("migrates V1 config to V3 in memory without rewriting disk", async () => {
    writeRawConfig({
      version: 1,
      users: {
        "user@example.com": {
          access_token: "v1-access-token",
          refresh_token: "v1-refresh-token",
          token_expires_at: futureDate,
        },
      },
      profiles: {
        default: { user: "user@example.com", workspace_id: "12345678-1234-4abc-8def-123456789012" },
      },
      current_user: "user@example.com",
    });

    // readPlatformConfig triggers in-memory migration
    const { readPlatformConfig } = await import("./context");
    const config = await readPlatformConfig();

    // In-memory: V3 with storage: "file" and inferred legacy email metadata.
    expect(config.version).toBe(3);
    const userEntry = config.users["user@example.com"];
    expect(userEntry).toBeDefined();
    expect(userEntry!.storage).toBe("file");
    expect(userEntry!.email).toBe("user@example.com");
    expect(userEntry!.token_expires_at).toBe(futureDate);
    if (userEntry!.storage !== "file") {
      throw new Error("Expected file-backed user entry");
    }
    expect(userEntry!.access_token).toBe("v1-access-token");
    expect(userEntry!.refresh_token).toBe("v1-refresh-token");

    // Disk: still V1 (not rewritten to V3)
    expect(readRawConfig().version).toBe(1);
  });
});

describe("V3 config written by SDK 1.x", () => {
  const futureDate = new Date(Date.now() + 3600 * 1000).toISOString();

  beforeEach(() => {
    resetKeyringState();
  });

  test("raises min_sdk_version to the SDK 2 format while keeping platform settings and scoped user keys", async () => {
    const profile = {
      user: "file@example.com",
      workspace_id: "12345678-1234-4abc-8def-123456789012",
      platform_url: "https://api.dev.tailor.tech",
      oauth2_client_id: "dev-client",
      console_url: "https://console.dev.tailor.tech",
    };
    const scopedUser = {
      storage: "file",
      access_token: "scoped-access-token",
      token_expires_at: futureDate,
    };
    writeRawConfig({
      version: 3,
      min_sdk_version: "1.70.0",
      users: { "https://api.dev.tailor.tech|file@example.com": scopedUser },
      profiles: { dev: profile },
      current_user: "file@example.com",
    });

    writePlatformConfig(await readPlatformConfig());

    expect(readRawConfig()).toMatchObject({
      version: 3,
      min_sdk_version: "2.0.0",
      users: { "https://api.dev.tailor.tech|file@example.com": scopedUser },
      profiles: { dev: profile },
    });
  });
});

describe("unknown config keys", () => {
  const futureDate = new Date(Date.now() + 3600 * 1000).toISOString();
  const workspaceId = "12345678-1234-4abc-8def-123456789012";

  beforeEach(() => {
    resetKeyringState();
  });

  test.each([
    {
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "user-sub": {
          storage: "file",
          access_token: "access-token",
          token_expires_at: futureDate,
          email: "user@example.com",
          future_user: "user",
        },
      },
      current_user: "user-sub",
    },
    {
      version: 2,
      min_sdk_version: "1.29.0",
      users: {
        "user@example.com": {
          storage: "keyring",
          token_expires_at: futureDate,
          future_user: "user",
        },
      },
      current_user: "user@example.com",
    },
    {
      version: 1,
      users: {
        "user@example.com": {
          access_token: "access-token",
          token_expires_at: futureDate,
          future_user: "user",
        },
      },
      current_user: "user@example.com",
    },
  ])("keeps unknown keys when a V$version config is read and written back", async (config) => {
    const user = config.current_user;
    writeRawConfig({
      ...config,
      future_top: "top",
      profiles: { default: { user, workspace_id: workspaceId, future_profile: "profile" } },
    });

    writePlatformConfig(await readPlatformConfig());

    expect(readRawConfig()).toMatchObject({
      version: 3,
      future_top: "top",
      users: { [user]: { future_user: "user" } },
      profiles: { default: { future_profile: "profile" } },
    });
  });

  test.each([
    {
      name: "an older version's user email",
      config: {
        version: 2,
        min_sdk_version: "1.29.0",
        users: { "user-sub": { storage: "keyring", token_expires_at: futureDate, email: null } },
        profiles: {},
        current_user: "user-sub",
      },
    },
    {
      name: "a V1 config's latest_min_sdk_version",
      config: {
        version: 1,
        latest_min_sdk_version: "next",
        users: { "user@example.com": { access_token: "token", token_expires_at: futureDate } },
        profiles: {},
        current_user: "user@example.com",
      },
    },
  ])(
    "keeps the config readable after migrating $name that the older format does not validate",
    async ({ config }) => {
      writeRawConfig(config);

      writePlatformConfig(await readPlatformConfig());

      await expect(readPlatformConfig()).resolves.toMatchObject({ version: 3 });
    },
  );

  test("drops file tokens left on a keyring user while keeping its other keys", async () => {
    writeRawConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "user-sub": {
          storage: "keyring",
          token_expires_at: futureDate,
          access_token: "stale-access-token",
          refresh_token: "stale-refresh-token",
          future_user: "user",
        },
      },
      profiles: {},
      current_user: "user-sub",
    });

    writePlatformConfig(await readPlatformConfig());

    expect(readRawConfig().users["user-sub"]).toEqual({
      storage: "keyring",
      token_expires_at: futureDate,
      future_user: "user",
    });
  });
});

describe.skipIf(process.platform === "win32")("writePlatformConfig file permissions", () => {
  test("writes the config file with mode 0600 and its directory with mode 0700", () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });

    const configPath = path.join(configDir, "config.yaml");
    const fileMode = fs.statSync(configPath).mode & 0o777;
    const dirMode = fs.statSync(path.dirname(configPath)).mode & 0o777;

    expect(fileMode).toBe(0o600);
    expect(dirMode).toBe(0o700);
  });

  test("tightens permissions when overwriting a config file that was world-readable", () => {
    const configPath = path.join(configDir, "config.yaml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "stale: true", { mode: 0o644 });
    fs.chmodSync(configPath, 0o644);

    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });

    const fileMode = fs.statSync(configPath).mode & 0o777;
    expect(fileMode).toBe(0o600);
  });

  test("tightens existing world-readable config on read, without a write", async () => {
    const configPath = path.join(configDir, "config.yaml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.chmodSync(path.dirname(configPath), 0o755);
    const yaml =
      "version: 2\nmin_sdk_version: 1.29.0\nusers: {}\nprofiles: {}\ncurrent_user: null\n";
    fs.writeFileSync(configPath, yaml, { mode: 0o644 });
    fs.chmodSync(configPath, 0o644);

    const { readPlatformConfig } = await import("./context");
    await readPlatformConfig();

    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(configPath)).mode & 0o777).toBe(0o700);
  });
});

describe("platformConfigExists", () => {
  test("reports whether the platform config file is present without creating it", async () => {
    const file = path.join(configDir, "config.yaml");
    expect(platformConfigExists()).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "profiles: {}\n");
    expect(platformConfigExists()).toBe(true);
  });
});

describe("loadStoredAccessTokenWithoutRefresh", () => {
  const farFuture = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const soon = new Date(Date.now() + 30 * 1000).toISOString();

  function storeLogin(
    expiresAt: string,
    profiles: Record<string, { user: string; workspace_id: string }> = {},
  ) {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        testuser: {
          access_token: "stored-access",
          refresh_token: "stored-refresh",
          token_expires_at: expiresAt,
          storage: "file",
        },
      },
      profiles: profiles,
      current_user: "testuser",
    });
  }

  beforeEach(() => {
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    clientMocks.refreshToken.mockClear();
  });

  test("returns the stored token while it is not due for renewal", async () => {
    storeLogin(farFuture);

    const result = await loadStoredAccessTokenWithoutRefresh({});

    expect(result?.accessToken).toBe("stored-access");
  });

  test("returns nothing, and neither refreshes nor rewrites the config, when renewal is due", async () => {
    storeLogin(soon);
    const before = fs.readFileSync(path.join(configDir, "config.yaml"), "utf8");

    const result = await loadStoredAccessTokenWithoutRefresh({});

    expect(result).toBeUndefined();
    expect(clientMocks.refreshToken).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(configDir, "config.yaml"), "utf8")).toBe(before);
  });

  test("uses the profile's user", async () => {
    storeLogin(farFuture, {
      staging: { user: "testuser", workspace_id: "12345678-1234-4abc-8def-123456789012" },
    });

    const result = await loadStoredAccessTokenWithoutRefresh({ profile: "staging" });

    expect(result?.accessToken).toBe("stored-access");
  });

  test("returns nothing for a missing profile while the current user is logged in", async () => {
    storeLogin(farFuture);

    expect(await loadStoredAccessTokenWithoutRefresh({ profile: "missing" })).toBeUndefined();
  });

  test("returns nothing when no one is logged in", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {},
      current_user: null,
    });

    expect(await loadStoredAccessTokenWithoutRefresh({})).toBeUndefined();
  });
});
