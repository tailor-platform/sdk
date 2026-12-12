import { onTestFinished, vi } from "vitest";
import { writePlatformConfig } from "#/cli/platform/context";
import { resetSecretRegistry } from "#/cli/ui/logger";
import { tempPlatformConfigDirForTest } from "./platform-config-dir";

/** User that {@link platformLoginForTest} logs in as the current user. */
const testUser = "tester@example.com";

/** Access token stored for {@link testUser}. */
export const testAccessToken = "test-access-token-of-tester";

/** A workspace ID that passes the CLI's UUID check. */
export const testWorkspaceId = "11111111-2222-4333-8444-555555555555";

/** Default organization and folder stored on a user. */
type TestUserDefaults = {
  organizationId: string;
  folderId?: string | undefined;
};

/** A profile {@link platformLoginForTest} stores, logged in as its own user. */
type TestProfileLogin = {
  workspaceId: string;
  /** Access token of the profile's user; defaults to `test-access-token-of-<profile>`. */
  token?: string | undefined;
  /** Whether the profile refuses commands that change the workspace. */
  readonly?: boolean | undefined;
  /** The profile's default machine user. */
  machineUser?: string | undefined;
  /** Whether a command may run as a machine user other than {@link TestProfileLogin.machineUser}. */
  machineUserOverride?: "allow" | "deny" | undefined;
  /** The profile's Platform API URL. */
  platformUrl?: string | undefined;
  /** The profile's Console URL. */
  consoleUrl?: string | undefined;
  /** Defaults stored on the profile's user. */
  defaults?: TestUserDefaults | undefined;
};

/** What {@link platformLoginForTest} sets up besides the current user's stored login. */
export type PlatformLoginOptions = {
  /** Set as `TAILOR_PLATFORM_WORKSPACE_ID`, which politty passes to commands as `--workspace-id`. */
  workspaceId?: string | undefined;
  /** Profiles to store, keyed by name. */
  profiles?: Record<string, TestProfileLogin> | undefined;
  /** Set as `TAILOR_PLATFORM_TOKEN`, which takes precedence over every stored login. */
  envToken?: string | undefined;
  /** Defaults stored on the current user. */
  defaults?: TestUserDefaults | undefined;
};

/**
 * Access token {@link platformLoginForTest} stores for a profile's user.
 * @param profile - Profile name
 * @returns The token, unless the profile set its own
 */
export function testProfileToken(profile: string): string {
  return `test-access-token-of-${profile}`;
}

/**
 * Log the CLI in for the current test through the inputs the Platform loaders read: a temporary
 * config directory holding a stored login for {@link testUser} and for each profile's user, and
 * the given environment variables. When the test finishes, the environment is restored and the
 * tokens the loaders registered as secrets are no longer redacted. Call it in a test, a
 * `beforeEach`, or an `aroundEach`.
 * @param options - Workspace, profiles, environment token, and user defaults to set up
 * @returns The config directory
 */
export function platformLoginForTest(options: PlatformLoginOptions = {}): string {
  const configDir = tempPlatformConfigDirForTest();
  const profiles = Object.entries(options.profiles ?? {});
  const storedLogin = (token: string, defaults: TestUserDefaults | undefined) => ({
    storage: "file" as const,
    access_token: token,
    token_expires_at: "2099-12-31T00:00:00Z",
    ...(defaults && { default_organization_id: defaults.organizationId }),
    ...(defaults?.folderId !== undefined && { default_folder_id: defaults.folderId }),
  });
  writePlatformConfig({
    version: 3,
    min_sdk_version: "2.0.0",
    users: {
      [testUser]: storedLogin(testAccessToken, options.defaults),
      ...Object.fromEntries(
        profiles.map(([name, profile]) => [
          `${name}@example.com`,
          storedLogin(profile.token ?? testProfileToken(name), profile.defaults),
        ]),
      ),
    },
    profiles: Object.fromEntries(
      profiles.map(([name, profile]) => [
        name,
        {
          user: `${name}@example.com`,
          workspace_id: profile.workspaceId,
          ...(profile.readonly !== undefined && { readonly: profile.readonly }),
          ...(profile.machineUser !== undefined && { machine_user: profile.machineUser }),
          ...(profile.machineUserOverride !== undefined && {
            machine_user_override: profile.machineUserOverride,
          }),
          ...(profile.platformUrl !== undefined && { platform_url: profile.platformUrl }),
          ...(profile.consoleUrl !== undefined && { console_url: profile.consoleUrl }),
        },
      ]),
    ),
    current_user: testUser,
  });
  if (options.workspaceId !== undefined) {
    vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", options.workspaceId);
  }
  if (options.envToken !== undefined) {
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", options.envToken);
  }
  onTestFinished(() => {
    vi.unstubAllEnvs();
    resetSecretRegistry();
  });
  return configDir;
}
