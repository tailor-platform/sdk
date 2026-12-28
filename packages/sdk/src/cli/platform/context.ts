import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import { parseYAML, stringifyYAML, YAMLException } from "confbox/yaml";
import { lt as semverLt } from "semver";
import { z } from "zod";
import {
  findWorkspaceIdEnvFile,
  globalArgsApplied,
  type MachineUserInputSource,
  profileUpdateArgs,
  recoveryContextArgs,
} from "#/cli/args/args";
import { readStringEnv, resolveProfileName } from "#/cli/args/env-vars";
import { errorToJson } from "#/cli/errors/error-json";
import {
  CLIError,
  formatCommandHint,
  isCLIError,
  locatedCLIError,
  profileNotFoundError,
  toError,
} from "#/cli/errors/errors";
import { type CLIWarning, reportWarning } from "#/cli/errors/warnings";
import { readPackageJson } from "#/cli/process/package-json";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import {
  defaultPlatformBaseUrl,
  fetchUserInfo,
  getConsoleBaseUrl,
  getPlatformBaseUrl,
  initOAuth2Client,
  normalizeBaseUrl,
  registerAccessTokenSource,
  rememberPlatformConfigForToken,
  type AccessTokenSource,
  type PlatformClientConfig,
} from "./client";
import { platformConfigFile } from "./config-dir";
import { type ConfigLockOptions, isConfigLockTimeout, withConfigLock } from "./config-lock";
import { acceptsPinnedMachineUser } from "./machine-user";
import { tightenSecretFilePermissions, writeSecretFile } from "./secret-file";
import {
  isKeyringAvailable,
  loadKeyringTokens,
  saveKeyringTokens,
  deleteKeyringTokens,
} from "./token-store";
import { untilAborted } from "./wait-error";
import type { CLIErrorCode } from "#/cli/errors/codes";

// Config schemas keep unknown keys so that rewriting a file written by a newer SDK does not drop them.
const pfProfileSchema = z.looseObject({
  user: z.string(),
  workspace_id: z.string(),
  readonly: z.boolean().optional(),
  machine_user: z.string().optional(),
  machine_user_override: z.enum(["allow", "deny"]).optional(),
  platform_url: z.url().optional(),
  oauth2_client_id: z.string().optional(),
  console_url: z.url().optional(),
});

const pfUserSchemaV1 = z.looseObject({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  token_expires_at: z.string(),
});

const pfUserKeyringSchema = z.looseObject({
  storage: z.literal("keyring"),
  token_expires_at: z.string(),
});

const pfUserFileSchema = z.looseObject({
  storage: z.literal("file"),
  token_expires_at: z.string(),
  access_token: z.string(),
  refresh_token: z.string().optional(),
});

const pfUserSchemaV2 = z.discriminatedUnion("storage", [pfUserKeyringSchema, pfUserFileSchema]);

const pfUserIdentitySchemaV3 = z.strictObject({
  email: z.string().optional(),
});

const pfUserMetadataV3 = {
  ...pfUserIdentitySchemaV3.shape,
  default_organization_id: z.string().optional(),
  default_folder_id: z.string().optional(),
};

const pfUserKeyringSchemaV3 = pfUserKeyringSchema.extend(pfUserMetadataV3);

const pfUserFileSchemaV3 = pfUserFileSchema.extend(pfUserMetadataV3);

const pfUserSchemaV3 = z.discriminatedUnion("storage", [pfUserKeyringSchemaV3, pfUserFileSchemaV3]);

const pfConfigSchemaV1 = z.looseObject({
  version: z.literal(1),
  users: z.partialRecord(z.string(), pfUserSchemaV1),
  profiles: z.partialRecord(z.string(), pfProfileSchema),
  current_user: z.string().nullable(),
});

const V2_CONFIG_VERSION = 2;
const LATEST_CONFIG_VERSION = 3;
const V2_MIN_SDK_VERSION = "1.29.0";
const V3_MIN_SDK_VERSION = "2.0.0";

const semverSchema = z.templateLiteral([
  z.number().int(),
  ".",
  z.number().int(),
  ".",
  z.number().int(),
]);

const pfConfigSchemaV2 = z.looseObject({
  version: z.literal(V2_CONFIG_VERSION),
  min_sdk_version: semverSchema,
  latest_version: z.number().int().optional(),
  latest_min_sdk_version: semverSchema.optional(),
  users: z.partialRecord(z.string(), pfUserSchemaV2),
  profiles: z.partialRecord(z.string(), pfProfileSchema),
  current_user: z.string().nullable(),
});

const pfConfigSchemaV3 = z.looseObject({
  version: z.literal(LATEST_CONFIG_VERSION),
  min_sdk_version: semverSchema,
  latest_version: z.number().int().optional(),
  latest_min_sdk_version: semverSchema.optional(),
  users: z.partialRecord(z.string(), pfUserSchemaV3),
  profiles: z.partialRecord(z.string(), pfProfileSchema),
  current_user: z.string().nullable(),
});

type PfConfigV1 = z.output<typeof pfConfigSchemaV1>;
type PfConfigV2 = z.output<typeof pfConfigSchemaV2>;
type PfConfig = z.output<typeof pfConfigSchemaV3>;
type PfUser = z.output<typeof pfUserSchemaV3>;
type PfProfile = z.output<typeof pfProfileSchema>;
type UserTokens = { accessToken: string; refreshToken?: string | undefined };
/** Options for {@link loadWorkspaceId}. */
export type LoadWorkspaceIdOptions = {
  workspaceId?: string | undefined;
  profile?: string | undefined;
};
/** Options for {@link loadAccessToken}. */
export type LoadAccessTokenOptions = {
  profile?: string | undefined;
  /**
   * Stops the wait for the CLI's config file while another `tailor` command holds it, and the
   * wait for a stored login token's refresh, which goes on and stores the new token.
   */
  signal?: AbortSignal | undefined;
};
type ProfileSelectionOptions = {
  profile?: string | undefined;
};
type LoadPlatformClientConfigOptions = {
  profile?: string | undefined;
  allowMissingProfile?: boolean | undefined;
};
type LoadConsoleBaseUrlOptions = {
  profile?: string | undefined;
  allowMissingProfile?: boolean | undefined;
};
type LoadMachineUserNameOptions = {
  machineUser?: string | undefined;
  machineUserSource?: MachineUserInputSource | undefined;
  profile?: string | undefined;
};
type ExplicitMachineUser = {
  source: MachineUserInputSource;
  value: string;
};

export type AuthStatus = {
  authenticated: boolean;
  identity: string | null;
  identitySource: "environment" | "profile" | "default" | "none";
  profile: string | null;
  workspaceId: string | null;
  permission: "read" | "write";
  platformUrl: string;
  tokenStatus: "environment" | "valid" | "refreshable" | "expired" | "missing";
};

function requirePlatformConfigFile(): string {
  const file = platformConfigFile();
  if (!file) {
    throw CLIError({
      code: "USER_CONFIG_DIRECTORY_NOT_FOUND",
      message: "User home directory not found",
      suggestion:
        "Set HOME, or set XDG_CONFIG_HOME to an absolute path, so the CLI can locate its config directory.",
    });
  }
  return file;
}

/**
 * Whether the platform config file exists. Unlike `readPlatformConfig`, this never creates it,
 * so a background check can run on a machine that has never logged in without side effects.
 * @returns true when the config file is present
 */
export function platformConfigExists(): boolean {
  const file = platformConfigFile();
  return file !== undefined && fs.existsSync(file);
}

type ProfilePlatformSettings = {
  platform_url?: string | undefined;
  oauth2_client_id?: string | undefined;
  console_url?: string | undefined;
};

/**
 * Convert stored profile platform fields to platform client settings.
 * @param profile - Profile platform settings
 * @returns Platform client settings
 */
export function platformConfigFromProfile(
  profile: ProfilePlatformSettings | undefined,
): PlatformClientConfig | undefined {
  const config = {
    ...(profile?.platform_url ? { platformUrl: profile.platform_url } : {}),
    ...(profile?.oauth2_client_id ? { oauth2ClientId: profile.oauth2_client_id } : {}),
    ...(profile?.console_url ? { consoleUrl: profile.console_url } : {}),
  };
  return Object.keys(config).length > 0 ? config : undefined;
}

type SelectedProfile = {
  profile: string | undefined;
  /** The entry inside the config, so a change to it is written with the config. */
  profileEntry: PfProfile | undefined;
  user: string | null;
  platformConfig: PlatformClientConfig | undefined;
};

/**
 * Resolve the selected profile, its user, and its platform settings; without a profile, the current user.
 * @param config - Platform config
 * @param profileOption - Profile name; falls back to TAILOR_PLATFORM_PROFILE
 * @returns The selection, or undefined when the named profile does not exist
 */
export function selectProfile(
  config: PfConfig,
  profileOption: string | undefined,
): SelectedProfile | undefined {
  const profile = resolveProfileName(profileOption);
  const profileEntry = profile ? config.profiles[profile] : undefined;
  if (profile && !profileEntry) return undefined;
  return {
    profile,
    profileEntry,
    user: profileEntry ? profileEntry.user : config.current_user,
    platformConfig: platformConfigFromProfile(profileEntry),
  };
}

/**
 * Resolve the selected profile like {@link selectProfile}, requiring a named profile to exist.
 * @param config - Platform config
 * @param profileOption - Profile name; falls back to TAILOR_PLATFORM_PROFILE
 * @returns The selection
 */
export function requireSelectedProfile(
  config: PfConfig,
  profileOption: string | undefined,
): SelectedProfile {
  const selected = selectProfile(config, profileOption);
  if (!selected) {
    const profile = resolveProfileName(profileOption);
    throw profileNotFoundError(assertDefined(profile, "Only a named profile can be missing"));
  }
  return selected;
}

function platformUserKey(user: string, config?: PlatformClientConfig): string {
  const platformUrl = getPlatformBaseUrl(config);
  if (platformUrl === normalizeBaseUrl(defaultPlatformBaseUrl)) {
    return user;
  }
  return `${platformUrl}|${user}`;
}

function userFromPlatformUserKey(userKey: string, config?: PlatformClientConfig): string {
  const platformPrefix = `${getPlatformBaseUrl(config)}|`;
  return userKey.startsWith(platformPrefix) ? userKey.slice(platformPrefix.length) : userKey;
}

function canUseLegacyUserKey(platformUrl: string): boolean {
  try {
    return getPlatformBaseUrl() === platformUrl;
  } catch {
    return false;
  }
}

type UserEntryLookupOptions = {
  allowLegacyUserKey?: boolean | undefined;
};

type StoredUserTokensLookup = UserEntryLookupOptions & {
  platformConfig?: PlatformClientConfig | undefined;
  /** Selected profile for login recovery */
  profile?: string | undefined;
};

function isUserKeyOnPlatform(userKey: string, platformConfig?: PlatformClientConfig): boolean {
  const platformUrl = getPlatformBaseUrl(platformConfig);
  return platformUrl === normalizeBaseUrl(defaultPlatformBaseUrl)
    ? !userKey.includes("|")
    : userKey.startsWith(`${platformUrl}|`);
}

/**
 * List the users that are logged in on a platform.
 * @param users - The `users` of the platform configuration
 * @param platformConfig - Platform to list; defaults to `TAILOR_PLATFORM_URL`, then the default platform
 * @returns The email of each user that has one, otherwise its user name
 */
export function listUsersOnPlatform(
  users: PfConfig["users"],
  platformConfig?: PlatformClientConfig,
): string[] {
  return Object.entries(users).flatMap(([userKey, entry]) =>
    isUserKeyOnPlatform(userKey, platformConfig)
      ? [entry?.email ?? userFromPlatformUserKey(userKey, platformConfig)]
      : [],
  );
}

function findUserByEmail(
  users: PfConfig["users"],
  email: string,
  platformConfig?: PlatformClientConfig,
) {
  return Object.entries(users).find(
    ([key, entry]) => entry?.email === email && isUserKeyOnPlatform(key, platformConfig),
  );
}

function findUserEntry(
  config: PfConfig,
  user: string,
  platformConfig?: PlatformClientConfig,
  opts: UserEntryLookupOptions = {},
) {
  const userKey = platformUserKey(user, platformConfig);
  const userEntry = config.users[userKey];
  if (userEntry) {
    return { userKey, userEntry };
  }
  const emailMatch = findUserByEmail(config.users, user, platformConfig);
  if (emailMatch?.[1]) {
    return { userKey: emailMatch[0], userEntry: emailMatch[1] };
  }
  const platformUrl = getPlatformBaseUrl(platformConfig);
  if (
    userKey !== user &&
    (opts.allowLegacyUserKey === false || !canUseLegacyUserKey(platformUrl))
  ) {
    return { userKey, userEntry };
  }
  const legacyEntry = config.users[user];
  return legacyEntry ? { userKey: user, userEntry: legacyEntry } : { userKey, userEntry };
}

/**
 * Resolve the config user key that would be used for a user on the selected platform.
 * @param config - Platform config
 * @param user - User name
 * @param platformConfig - Optional platform connection settings
 * @param opts - Token lookup options
 * @returns Resolved config user key
 */
export function resolveUserTokenKey(
  config: PfConfig,
  user: string,
  platformConfig?: PlatformClientConfig,
  opts?: UserEntryLookupOptions,
): string {
  return findUserEntry(config, user, platformConfig, opts).userKey;
}

export function resolveConfigUser(
  config: PfConfig,
  user: string,
  platformConfig?: PlatformClientConfig,
  opts?: UserEntryLookupOptions,
): string | undefined {
  const { userKey, userEntry } = findUserEntry(config, user, platformConfig, opts);
  return userEntry ? userFromPlatformUserKey(userKey, platformConfig) : undefined;
}

/**
 * Check whether tokens are registered for a user on the selected platform.
 * @param config - Platform config
 * @param user - User name
 * @param platformConfig - Optional platform connection settings
 * @param opts - Token lookup options
 * @returns True when the user has a registered token entry
 */
export function hasUserTokenEntry(
  config: PfConfig,
  user: string,
  platformConfig?: PlatformClientConfig,
  opts?: UserEntryLookupOptions,
): boolean {
  return findUserEntry(config, user, platformConfig, opts).userEntry !== undefined;
}

function hasUserKeyForName(users: Record<string, unknown>, user: string): boolean {
  return users[user] !== undefined || Object.keys(users).some((key) => key.endsWith(`|${user}`));
}

function hasUserEmailEntry(users: PfConfig["users"], user: string): boolean {
  return Object.values(users).some((entry) => entry?.email === user);
}

/**
 * Check whether any platform has tokens registered for a user.
 * @param config - Platform config
 * @param user - User name
 * @returns True when the user has a token entry for any platform
 */
export function hasAnyUserTokenEntry(config: Pick<PfConfig, "users">, user: string): boolean {
  return hasUserKeyForName(config.users, user) || hasUserEmailEntry(config.users, user);
}

type ObjectSchema = { shape: object };

function declaredKeys(...schemas: ObjectSchema[]): Set<string> {
  return new Set(schemas.flatMap((schema) => Object.keys(schema.shape)));
}

const v2ConfigKeys = declaredKeys(pfConfigSchemaV2);
const v2UserKeys = declaredKeys(pfUserKeyringSchema, pfUserFileSchema);
const userTokenKeys = v2UserKeys.union(declaredKeys(pfUserIdentitySchemaV3));
// An older format does not validate keys a later format declares, so migration drops them.
const v2OnlyConfigKeys = v2ConfigKeys.difference(declaredKeys(pfConfigSchemaV1));
const v3OnlyConfigKeys = declaredKeys(pfConfigSchemaV3).difference(v2ConfigKeys);
const v3OnlyUserKeys = declaredKeys(pfUserKeyringSchemaV3, pfUserFileSchemaV3).difference(
  v2UserKeys,
);

function withoutKeys<T extends object>(entry: T, keys: ReadonlySet<string>): T {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !keys.has(key))) as T;
}

/**
 * Migrate a v1 config to v2.
 * Tokens are kept in the config file (storage: "file") during migration.
 * They will be moved to the OS keyring on next login or token refresh.
 * @param v1Config - v1 configuration to migrate
 * @returns Migrated v2 configuration
 */
function migrateV1ToV2(v1Config: PfConfigV1): PfConfigV2 {
  const users: PfConfigV2["users"] = {};

  for (const [name, v1User] of Object.entries(v1Config.users)) {
    if (!v1User) continue;

    users[name] = { ...v1User, storage: "file" };
  }

  return {
    ...withoutKeys(v1Config, v2OnlyConfigKeys),
    version: V2_CONFIG_VERSION,
    min_sdk_version: V2_MIN_SDK_VERSION,
    users,
  };
}

function inferEmailFromUserId(user: string): string | undefined {
  return z.email().safeParse(user).success ? user : undefined;
}

function migrateV2ToV3(v2Config: PfConfigV2): PfConfig {
  const users: PfConfig["users"] = {};

  for (const [user, entry] of Object.entries(v2Config.users)) {
    if (!entry) continue;
    const email = inferEmailFromUserId(user);
    users[user] = {
      ...withoutKeys(entry, v3OnlyUserKeys),
      ...(email ? { email } : {}),
    };
  }

  return {
    ...withoutKeys(v2Config, v3OnlyConfigKeys),
    version: LATEST_CONFIG_VERSION,
    min_sdk_version: V3_MIN_SDK_VERSION,
    users,
  };
}

function migrateV1ToV3(v1Config: PfConfigV1): PfConfig {
  return migrateV2ToV3(migrateV1ToV2(v1Config));
}

const KEYRING_RECOVERY_SUGGESTION =
  "Restore access to the OS keyring and try again, or run 'tailor login' in this environment to authenticate again.\nFor non-interactive environments, set TAILOR_PLATFORM_TOKEN.";

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function trySaveTokensInKeyring(user: string, tokens: UserTokens): Promise<boolean> {
  if (!(await isKeyringAvailable())) {
    reportWarning(
      {
        type: "keyringUnavailable",
        message: "System keyring is not available. Tokens will be stored in the config file.",
        suggestion: "Set the TAILOR_PLATFORM_TOKEN environment variable for CI environments.",
        context: {},
      },
      { onceKey: "keyringUnavailable" },
    );
    return false;
  }
  try {
    await saveKeyringTokens(user, tokens);
    return true;
  } catch (error) {
    reportWarning(
      {
        type: "keyringStoreFailed",
        message: `System keyring failed to store credentials. Tokens will be stored in the config file. ${formatUnknownError(error)}`,
        context: { error: errorToJson(error).error },
      },
      { onceKey: "keyringStoreFailed" },
    );
    return false;
  }
}

type WarnIfNewerConfigAvailableConfig = {
  latest_version?: number | undefined;
  latest_min_sdk_version?: string | undefined;
};

async function warnIfNewerConfigAvailable(config: WarnIfNewerConfigAvailableConfig) {
  const latestMinSdkVersion = config.latest_min_sdk_version;
  if (!latestMinSdkVersion) return;
  const packageJson = await readPackageJson();
  const sdkVersion = packageJson.version ?? "0.0.0";
  if (semverLt(sdkVersion, latestMinSdkVersion)) {
    reportWarning(
      {
        type: "newerConfigVersionAvailable",
        message: `A newer config version (${String(config.latest_version)}) is available.`,
        suggestion: `Update your SDK to >= ${latestMinSdkVersion}: pnpm update @tailor-platform/sdk`,
        context: {
          ...(config.latest_version === undefined ? {} : { latestVersion: config.latest_version }),
          latestMinSdkVersion,
        },
      },
      { onceKey: "newerConfigVersionAvailable" },
    );
  }
}

/**
 * Read Tailor Platform CLI configuration, migrating from v1 if necessary.
 * @returns Parsed platform configuration
 */
export async function readPlatformConfig(): Promise<PfConfig> {
  const configPath = requirePlatformConfigFile();

  if (!fs.existsSync(configPath)) {
    const config: PfConfig = {
      version: LATEST_CONFIG_VERSION,
      min_sdk_version: V3_MIN_SDK_VERSION,
      users: {},
      profiles: {},
      current_user: null,
    };
    writePlatformConfig(config);
    return config;
  }

  const rawConfig = readPlatformConfigYAML(configPath);

  // Legacy installs may have left the config world-readable (umask default
  // 0o644). Tighten it here so users who only run read-only commands still
  // get the secret-file permissions applied without waiting for a write.
  tightenSecretFilePermissions(configPath);

  // Check for unsupported future versions
  const version =
    rawConfig != null && typeof rawConfig === "object" && "version" in rawConfig
      ? rawConfig.version
      : undefined;
  if (typeof version === "number" && version > LATEST_CONFIG_VERSION) {
    const minSdk =
      "min_sdk_version" in (rawConfig as object)
        ? String((rawConfig as { min_sdk_version: unknown }).min_sdk_version)
        : undefined;
    throw CLIError({
      code: "PLATFORM_CONFIG_VERSION_UNSUPPORTED",
      message: `Config file uses version ${version}, but this SDK only supports up to version ${LATEST_CONFIG_VERSION}.`,
      suggestion: minSdk
        ? `Update your SDK to >= ${minSdk}: pnpm update @tailor-platform/sdk`
        : "Update your SDK: pnpm update @tailor-platform/sdk",
      context: {
        version,
        supportedVersion: LATEST_CONFIG_VERSION,
        minSdkVersion: minSdk ?? null,
      },
    });
  }

  // Try v3 first
  const v3Result = pfConfigSchemaV3.safeParse(rawConfig);
  if (v3Result.success) {
    await warnIfNewerConfigAvailable(v3Result.data);
    return v3Result.data;
  }

  // Try v2 next
  const v2Result = pfConfigSchemaV2.safeParse(rawConfig);
  if (v2Result.success) {
    await warnIfNewerConfigAvailable(v2Result.data);
    return migrateV2ToV3(v2Result.data);
  }

  // Fall back to v1 (convert to v3 in memory, but don't rewrite disk)
  const v1Result = pfConfigSchemaV1.safeParse(rawConfig);
  if (v1Result.success) {
    return migrateV1ToV3(v1Result.data);
  }

  // Neither v1, v2, nor v3
  throw platformConfigInvalidError(
    configPath,
    "The file may be corrupted or created by an incompatible SDK version.",
  );
}

function readPlatformConfigYAML(configPath: string): unknown {
  const source = fs.readFileSync(configPath, "utf-8");
  try {
    return parseYAML(source);
  } catch (error) {
    if (!(error instanceof YAMLException)) throw error;
    // The original message, reason, and mark quote the file, which may hold tokens.
    if (!error.mark) throw platformConfigInvalidError(configPath, "Invalid YAML.");
    const position = { line: error.mark.line + 1, column: error.mark.column + 1 };
    throw platformConfigInvalidError(
      configPath,
      `Invalid YAML at line ${position.line}, column ${position.column}.`,
      position,
    );
  }
}

type PlatformConfigPosition = {
  line: number;
  column: number;
};

function platformConfigInvalidError(
  configPath: string,
  details: string,
  position?: PlatformConfigPosition,
): CLIError {
  return locatedCLIError(
    { file: configPath, line: position?.line },
    {
      code: "PLATFORM_CONFIG_INVALID",
      message: "Failed to parse config file.",
      details,
      context: position && { column: position.column },
    },
  );
}

/**
 * Write Tailor Platform CLI configuration to disk in the latest format.
 *
 * The config file may contain access/refresh tokens when the OS keyring is
 * unavailable, so it is written via {@link writeSecretFile} so other users
 * on the host cannot read it.
 * @param config - Platform configuration to write
 */
export function writePlatformConfig(config: PfConfig) {
  writeSecretFile(
    requirePlatformConfigFile(),
    stringifyYAML({
      ...config,
      min_sdk_version: V3_MIN_SDK_VERSION,
      users: withoutKeyringFileTokens(config.users),
    }),
  );
}

function withoutKeyringFileTokens(users: PfConfig["users"]) {
  return Object.fromEntries(
    Object.entries(users).map(([userKey, entry]) => {
      if (entry?.storage !== "keyring") return [userKey, entry];
      const { access_token: _accessToken, refresh_token: _refreshToken, ...keyringEntry } = entry;
      return [userKey, keyringEntry];
    }),
  );
}

function validateUUID(value: string, source: string): string {
  const result = z.uuid().safeParse(value);
  if (!result.success) {
    throw CLIError({
      code: "WORKSPACE_ID_INVALID",
      message: `Invalid value from ${source}: must be a valid UUID`,
    });
  }
  return result.data;
}

interface RunningWorkspaceSelection {
  options: LoadWorkspaceIdOptions;
  given: LoadWorkspaceIdOptions;
}

const RUNNING_SELECTION_KEY: unique symbol = Symbol.for(
  "@tailor-platform/sdk/running-workspace-selection",
);

type GlobalWithRunningSelection = typeof globalThis & {
  [RUNNING_SELECTION_KEY]?: AsyncLocalStorage<RunningWorkspaceSelection>;
};

// Global, because a plugin package can load another copy of the SDK than the deploy it runs in.
const runningSelection = ((globalThis as GlobalWithRunningSelection)[RUNNING_SELECTION_KEY] ??=
  new AsyncLocalStorage<RunningWorkspaceSelection>());

function givenSelection(options: LoadWorkspaceIdOptions): LoadWorkspaceIdOptions {
  const running = runningSelection.getStore();
  if (!running) return options;
  const isRunning =
    options.workspaceId === undefined
      ? !options.profile || options.profile === running.options.profile
      : options.workspaceId === running.options.workspaceId &&
        options.profile === running.options.profile;
  return isRunning ? running.given : options;
}

/**
 * Run a task that selects its workspace with these options. A load in the task with the same options,
 * with their profile alone, or with none goes by the given ones.
 * @param options - Workspace and profile options of the task
 * @param task - Task to run
 * @param given - The options that did not come from an environment variable
 * @returns The task's result
 */
export function withWorkspaceSelection<T>(
  options: LoadWorkspaceIdOptions,
  task: () => T,
  given: LoadWorkspaceIdOptions = givenSelection(options),
): T {
  return runningSelection.run({ options, given }, task);
}

function profileWorkspaceConflictError(
  profile: string,
  profileWorkspaceId: string,
  variableWorkspaceId: string,
): CLIError {
  const envFile = findWorkspaceIdEnvFile(variableWorkspaceId);
  return CLIError({
    code: "PROFILE_WORKSPACE_CONFLICT",
    message: `Profile "${profile}" is for workspace ${profileWorkspaceId}, but TAILOR_PLATFORM_WORKSPACE_ID names workspace ${variableWorkspaceId}.`,
    details: envFile
      ? `The variable is set in ${envFile}.`
      : "The variable was set by the shell, or by the `tailor` command this runs in.",
    suggestion: `Pass \`workspaceId\` / \`--workspace-id\` to choose the workspace, or ${envFile ? `remove TAILOR_PLATFORM_WORKSPACE_ID from ${envFile}, and unset it if the shell sets it too,` : "unset TAILOR_PLATFORM_WORKSPACE_ID"} to use the profile's.`,
    context: { profile, profileWorkspaceId, variableWorkspaceId, envFile },
  });
}

/**
 * Load workspace ID from command options, environment variables, or platform config.
 * In CLI context, env fallback is also handled by politty's arg env option.
 * Priority: opts/workspaceId > env/workspaceId > opts/profile > error
 * A profile passed without `workspaceId` that is for another workspace than `TAILOR_PLATFORM_WORKSPACE_ID` throws a CLIError with code `PROFILE_WORKSPACE_CONFLICT`.
 * In a command, an `onDeployed` hook, or a frontend's `build` function, a call with no options, or with the profile of the command or the deploy alone, goes by the options of the command or the deploy.
 * @param opts - Workspace and profile options
 * @returns Resolved workspace ID
 */
export async function loadWorkspaceId(opts?: LoadWorkspaceIdOptions): Promise<string> {
  const workspaceId = await tryLoadWorkspaceId(opts);
  if (workspaceId) return workspaceId;

  throw CLIError({
    code: "WORKSPACE_ID_REQUIRED",
    message: "Workspace ID not found.",
    suggestion:
      "Specify the workspace ID with `workspaceId` / `--workspace-id`, or set the TAILOR_PLATFORM_WORKSPACE_ID environment variable.",
  });
}

/**
 * Load a workspace ID when one is explicitly configured, by the rules of {@link loadWorkspaceId}.
 * @param opts - Workspace and profile options
 * @returns Resolved workspace ID, or undefined when no source is configured
 */
export async function tryLoadWorkspaceId(
  opts?: LoadWorkspaceIdOptions,
): Promise<string | undefined> {
  const given = givenSelection(opts ?? {});
  if (given.workspaceId !== undefined) {
    return validateUUID(given.workspaceId, "`workspaceId` / `--workspace-id`");
  }

  const envWorkspaceId = readStringEnv("TAILOR_PLATFORM_WORKSPACE_ID");
  if (envWorkspaceId) {
    validateUUID(envWorkspaceId, "TAILOR_PLATFORM_WORKSPACE_ID environment variable");
    if (!given.profile) return envWorkspaceId;
  }

  const profile = resolveProfileName(opts?.profile || given.profile);
  if (!profile) return undefined;

  const pfConfig = await readPlatformConfig();
  const wsId = pfConfig.profiles[profile]?.workspace_id;
  if (!wsId) {
    throw profileNotFoundError(profile);
  }
  validateUUID(wsId, `profile "${profile}"`);
  if (envWorkspaceId && envWorkspaceId.toLowerCase() !== wsId.toLowerCase()) {
    throw profileWorkspaceConflictError(profile, wsId, envWorkspaceId);
  }
  return envWorkspaceId ?? wsId;
}

/**
 * Load machine user name from command options, environment variables, or platform config.
 * In CLI context, env fallback is also handled by politty's arg env option.
 * Priority: opts/machineUser > env/TAILOR_PLATFORM_MACHINE_USER_NAME > opts/profile (profile default) > undefined.
 * An explicitly empty `opts.machineUser` is rejected with a CLIError (`MACHINE_USER_NAME_EMPTY`) rather than falling back to the env var or profile default.
 * When the active profile has `machine_user_override: "deny"`, an explicit value that differs from the profile's machine user throws a CLIError with code `PROFILE_MACHINE_USER_OVERRIDE_DENIED`.
 * @param opts - Machine user and profile options
 * @returns Resolved machine user name, or undefined if not set
 */
export async function loadMachineUserName(
  opts?: LoadMachineUserNameOptions,
): Promise<string | undefined> {
  if (opts?.machineUser === "") {
    throw CLIError({
      code: "MACHINE_USER_NAME_EMPTY",
      message: "Machine user name cannot be empty.",
      suggestion:
        "Pass a non-empty machine user name, or omit the option to use the environment variable or profile default.",
    });
  }

  const envMachineUser = readStringEnv("TAILOR_PLATFORM_MACHINE_USER_NAME");
  const explicitMachineUser: ExplicitMachineUser | undefined = opts?.machineUser
    ? {
        source: opts.machineUserSource ?? "option",
        value: opts.machineUser,
      }
    : envMachineUser
      ? { source: "env", value: envMachineUser }
      : undefined;
  const explicit = explicitMachineUser?.value;

  const profile = resolveProfileName(opts?.profile);
  if (!profile) return explicit;

  const pfConfig = await readPlatformConfig();
  const entry = pfConfig.profiles[profile];
  if (!entry) {
    if (explicit) return explicit;
    throw profileNotFoundError(profile);
  }

  if (entry.machine_user && entry.machine_user_override === "deny") {
    if (explicit && !acceptsPinnedMachineUser(entry.machine_user, explicit)) {
      const details =
        explicitMachineUser.source === "env"
          ? `The machine user is being set to "${explicit}" via the TAILOR_PLATFORM_MACHINE_USER_NAME environment variable, which conflicts with this profile's pinned machine user "${entry.machine_user}".`
          : `This profile fixes the machine user to "${entry.machine_user}" for application-data commands.`;
      throw CLIError({
        code: "PROFILE_MACHINE_USER_OVERRIDE_DENIED",
        message: `Profile "${profile}" denies overriding the machine user.`,
        details,
        suggestion: `Omit the machine user option, unset TAILOR_PLATFORM_MACHINE_USER_NAME, or run ${formatCommandHint(
          {
            command: "tailor",
            args: profileUpdateArgs(profile, ["--machine-user-override", "allow"]),
          },
        )}.`,
      });
    }
    return entry.machine_user;
  }

  return explicit || entry.machine_user;
}

/**
 * Read the access token set through the environment, which takes precedence over any logged-in user.
 * @returns TAILOR_PLATFORM_TOKEN, or undefined when it is unset or empty
 */
export function readEnvironmentToken(): string | undefined {
  return readStringEnv("TAILOR_PLATFORM_TOKEN");
}

/**
 * Read the stored browser login for a profile without ever renewing it: no refresh request, no
 * config write, no lock. For best-effort background calls that may be abandoned mid-flight,
 * where a refresh could rotate the refresh token and lose the replacement. Pair it with
 * `initOperatorClient(token, config, { renewToken: false })`.
 * @param opts - Profile options
 * @param opts.profile - Profile name; falls back to TAILOR_PLATFORM_PROFILE, then the current user
 * @returns The stored access token and the profile's platform settings, or undefined when the
 *   named profile does not exist, there is no login, or the token is due for renewal
 */
export async function loadStoredAccessTokenWithoutRefresh(opts: {
  profile?: string | undefined;
}): Promise<{ accessToken: string; platformConfig: PlatformClientConfig | undefined } | undefined> {
  const pfConfig = await readPlatformConfig();
  const selected = selectProfile(pfConfig, opts.profile);
  if (!selected?.user) return undefined;
  const { profile, user, platformConfig } = selected;
  const stored = await readStoredToken(pfConfig, user, platformConfig, loginFailureFor(profile));
  if (isDueForRefresh(stored)) return undefined;
  return { accessToken: stored.tokens.accessToken, platformConfig };
}

/**
 * Load access token from environment variables, command options, or platform config.
 * In CLI context, profile env fallback is also handled by politty's arg env option.
 * Priority: env/TAILOR_PLATFORM_TOKEN > opts/profile > env/profile > config/currentUser > error
 * @param opts - Profile options
 * @returns Resolved access token
 */
export async function loadAccessToken(opts?: LoadAccessTokenOptions) {
  const profile = resolveProfileName(opts?.profile);
  const envToken = readEnvironmentToken();
  if (envToken) {
    logger.registerSecret(envToken);
    const platformConfig = await loadPlatformClientConfig({ profile, allowMissingProfile: true });
    rememberPlatformConfigForToken(envToken, platformConfig);
    return envToken;
  }

  const pfConfig = await readPlatformConfig();
  const { user, platformConfig: fromProfile } = requireSelectedProfile(pfConfig, profile);
  if (!user) {
    throw CLIError({
      code: "AUTH_TOKEN_NOT_FOUND",
      message: "Tailor Platform token not found.",
      suggestion: "Set TAILOR_PLATFORM_TOKEN or log in using the selected profile.",
      next: { command: "tailor", args: ["login", ...recoveryContextArgs({ profile })] },
      context: { profile: profile ?? null },
    });
  }
  const token = await resolveLatestToken({
    config: pfConfig,
    user,
    platformConfig: fromProfile,
    profile,
    signal: opts?.signal,
  });
  if (token.refreshable) {
    registerAccessTokenSource(
      token.accessToken,
      createStoredTokenSource({ token, platformConfig: fromProfile, profile }),
    );
  }
  return token.accessToken;
}

async function warnOfProfileWorkspaceConflict(profile: string | undefined): Promise<void> {
  try {
    await tryLoadWorkspaceId({ profile });
  } catch (error) {
    if (!isCLIError(error) || error.code !== "PROFILE_WORKSPACE_CONFLICT") return;
    reportWarning({
      type: "profileWorkspaceConflict",
      message: `${error.message} Commands that use a workspace stop with PROFILE_WORKSPACE_CONFLICT.`,
      suggestion: `To run those commands: ${error.suggestion}`,
      context: error.context as CLIWarning<"profileWorkspaceConflict">["context"],
    });
  }
}

/**
 * Resolve authentication metadata without returning token values.
 * @param opts - Profile options
 * @returns Authentication status for the active environment and profile
 */
export async function loadAuthStatus(opts?: ProfileSelectionOptions): Promise<AuthStatus> {
  await warnOfProfileWorkspaceConflict(opts?.profile);
  const profile = resolveProfileName(opts?.profile);
  const envToken = readEnvironmentToken();
  if (envToken) {
    logger.registerSecret(envToken);
    const config = await readPlatformConfig().catch(() => undefined);
    const selected = config && selectProfile(config, profile);
    const profileEntry = selected?.profileEntry;
    return {
      authenticated: true,
      identity: null,
      identitySource: "environment",
      profile: profile ?? null,
      workspaceId:
        readStringEnv("TAILOR_PLATFORM_WORKSPACE_ID") ?? profileEntry?.workspace_id ?? null,
      permission: profileEntry?.readonly === true ? "read" : "write",
      platformUrl: getPlatformBaseUrl(selected?.platformConfig),
      tokenStatus: "environment",
    };
  }

  const config = await readPlatformConfig();
  const { profileEntry, user: identity, platformConfig } = requireSelectedProfile(config, profile);
  const platformUrl = getPlatformBaseUrl(platformConfig);
  const workspaceId =
    readStringEnv("TAILOR_PLATFORM_WORKSPACE_ID") ?? profileEntry?.workspace_id ?? null;

  const identitySource = identity ? (profile ? "profile" : "default") : "none";
  let tokenStatus: AuthStatus["tokenStatus"] = "missing";
  if (identity) {
    const { userKey, userEntry } = findUserEntry(config, identity, platformConfig);
    if (userEntry) {
      const tokens = await resolveTokens(
        userEntry,
        userKey,
        identity,
        loginFailureFor(profile),
      ).catch(() => undefined);
      if (tokens) {
        const expired = new Date(userEntry.token_expires_at) <= new Date();
        if (!expired) {
          tokenStatus = "valid";
        } else {
          tokenStatus = tokens.refreshToken ? "refreshable" : "expired";
        }
      }
    }
  }

  return {
    authenticated: tokenStatus === "valid" || tokenStatus === "refreshable",
    identity,
    identitySource,
    profile: profile ?? null,
    workspaceId,
    permission: profileEntry?.readonly === true ? "read" : "write",
    platformUrl,
    tokenStatus,
  };
}

/** Where `workspace create` places a workspace when no location is given. */
export type UserWorkspaceDefaults = {
  organizationId: string;
  folderId?: string | undefined;
};

/**
 * Resolve the selected user's entry on the selected platform without a legacy-key fallback.
 * @param config - Platform config
 * @param selected - Selection from {@link selectProfile}
 * @returns The user's entry, or undefined when no user is selected or the user has no login on that platform
 */
export function resolveSelectedUserEntry(config: PfConfig, selected: SelectedProfile) {
  const { user, platformConfig } = selected;
  return user
    ? findUserEntry(config, user, platformConfig, { allowLegacyUserKey: false }).userEntry
    : undefined;
}

/**
 * Load the default organization and folder stored on the user that config-based authentication
 * selects. An environment token's identity is not a config user, so none apply while one is set.
 * @param opts - Profile options
 * @returns The user's defaults, or undefined when none apply
 */
export async function loadUserWorkspaceDefaults(
  opts?: ProfileSelectionOptions,
): Promise<UserWorkspaceDefaults | undefined> {
  if (readEnvironmentToken()) return undefined;
  const config = await readPlatformConfig();
  const selected = selectProfile(config, opts?.profile);
  const userEntry = selected && resolveSelectedUserEntry(config, selected);
  if (!userEntry?.default_organization_id) return undefined;
  return {
    organizationId: userEntry.default_organization_id,
    ...(userEntry.default_folder_id ? { folderId: userEntry.default_folder_id } : {}),
  };
}

/**
 * Load platform connection settings from the active profile.
 * @param opts - Profile options
 * @returns Resolved platform connection settings, or undefined for the default environment
 */
export async function loadPlatformClientConfig(
  opts?: LoadPlatformClientConfigOptions,
): Promise<PlatformClientConfig | undefined> {
  const profile = resolveProfileName(opts?.profile);
  if (!profile) {
    return undefined;
  }

  let pfConfig: PfConfig;
  try {
    pfConfig = await readPlatformConfig();
  } catch (error) {
    if (opts?.allowMissingProfile) {
      return undefined;
    }
    throw error;
  }
  const select = opts?.allowMissingProfile ? selectProfile : requireSelectedProfile;
  return select(pfConfig, profile)?.platformConfig;
}

/**
 * Load the Tailor Platform Console base URL from environment variables or the active profile.
 * @param opts - Profile options
 * @returns Resolved Console base URL
 */
export async function loadConsoleBaseUrl(opts?: LoadConsoleBaseUrlOptions): Promise<string> {
  const platformConfig = await loadPlatformClientConfig(opts);
  return getConsoleBaseUrl(platformConfig);
}

/**
 * Registers a token pair's values with the logger so they are redacted from diagnostic
 * log output, wherever they later flow (retries, error messages, etc.). Call this as soon
 * as a token is obtained, not just before it is persisted — code between the two points
 * (e.g. an intervening API call) can still fail or log diagnostically.
 * @param tokens - Access token and optional refresh token
 */
export function registerTokenSecrets(tokens: UserTokens): void {
  logger.registerSecret(tokens.accessToken);
  if (tokens.refreshToken) logger.registerSecret(tokens.refreshToken);
}

/**
 * Resolve the actual token values for a user, reading from keyring or config as appropriate.
 * @param userEntry - User entry from the config
 * @param user - User identifier
 * @param label - User-facing identifier used in error messages
 * @param loginFailure - Builds the error for credentials the keyring does not hold
 * @returns Access token and optional refresh token
 */
async function resolveTokens(
  userEntry: PfUser,
  user: string,
  label: string,
  loginFailure: LoginFailure,
): Promise<{ accessToken: string; refreshToken?: string | undefined }> {
  if (userEntry.storage === "keyring") {
    let tokens: UserTokens | undefined;
    try {
      tokens = await loadKeyringTokens(user);
    } catch (error) {
      throw CLIError({
        code: "KEYRING_READ_FAILED",
        message: `Failed to read credentials from OS keyring for "${label}". ${formatUnknownError(error)}`,
        suggestion: KEYRING_RECOVERY_SUGGESTION,
        cause: error,
      });
    }
    if (!tokens) {
      throw loginFailure(
        "AUTH_TOKEN_NOT_FOUND",
        `Credentials not found in OS keyring for "${label}".`,
        `Credentials may be missing or inaccessible from this environment (for example, due to sandbox restrictions).\n${KEYRING_RECOVERY_SUGGESTION}`,
      );
    }
    registerTokenSecrets(tokens);
    return tokens;
  }

  const tokens = {
    accessToken: userEntry.access_token,
    refreshToken: userEntry.refresh_token,
  };
  registerTokenSecrets(tokens);
  return tokens;
}

function userExtraFields(entry: PfUser | undefined) {
  if (!entry) return {};
  return withoutKeys(entry, userTokenKeys);
}

type RemoveUserAliasOptions = {
  carryExtraFields: boolean;
};

async function removeUserAlias(
  config: PfConfig,
  aliasKey: string,
  canonicalKey: string,
  opts: RemoveUserAliasOptions,
) {
  const entry = config.users[aliasKey];
  if (aliasKey === canonicalKey || !entry) return;
  const canonicalEntry = config.users[canonicalKey];
  if (opts.carryExtraFields && canonicalEntry) {
    config.users[canonicalKey] = { ...userExtraFields(entry), ...canonicalEntry };
  }
  if (entry.storage === "keyring") {
    await deleteKeyringTokens(aliasKey);
  }
  delete config.users[aliasKey];
}

type SaveUserTokensOptions = {
  platformConfig?: PlatformClientConfig | undefined;
  email?: string | undefined;
};

/**
 * Save tokens for a user, writing to keyring by default when available.
 * @param config - Platform config
 * @param user - User identifier
 * @param tokens - Token data to save
 * @param tokens.accessToken - Access token to save
 * @param tokens.refreshToken - Optional refresh token to save
 * @param expiresAt - Token expiration date
 * @param opts - Optional platform and user metadata
 */
export async function saveUserTokens(
  config: PfConfig,
  user: string,
  tokens: UserTokens,
  expiresAt: string,
  opts: SaveUserTokensOptions = {},
): Promise<void> {
  registerTokenSecrets(tokens);
  const userKey = platformUserKey(user, opts.platformConfig);
  const existing = config.users[userKey];
  const extraFields = userExtraFields(existing);
  const email = opts.email ?? existing?.email;
  if (await trySaveTokensInKeyring(userKey, tokens)) {
    config.users[userKey] = {
      ...extraFields,
      token_expires_at: expiresAt,
      storage: "keyring",
      ...(email ? { email } : {}),
    };
  } else {
    if (existing?.storage === "keyring") {
      await deleteKeyringTokens(userKey);
    }
    config.users[userKey] = {
      ...extraFields,
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      token_expires_at: expiresAt,
      storage: "file",
      ...(email ? { email } : {}),
    };
  }
}

/**
 * Delete tokens for a user from keyring if applicable.
 * @param config - Platform config
 * @param user - User identifier
 * @param platformConfig - Optional platform connection settings
 * @param opts - Token lookup options
 */
export async function deleteUserTokens(
  config: PfConfig,
  user: string,
  platformConfig?: PlatformClientConfig,
  opts?: UserEntryLookupOptions,
): Promise<void> {
  const { userKey, userEntry } = findUserEntry(config, user, platformConfig, opts);
  if (userEntry?.storage === "keyring") {
    await deleteKeyringTokens(userKey);
  }
  delete config.users[userKey];
}

/**
 * Resolve stored tokens for a user on the selected platform.
 * @param config - Platform config
 * @param user - User name
 * @param lookup - Platform, profile and user-key matching to look the user up with
 * @returns Stored user entry and token values, or undefined when the user is not logged in
 */
export async function loadStoredUserTokens(
  config: PfConfig,
  user: string,
  lookup: StoredUserTokensLookup = {},
): Promise<
  | {
      userEntry: PfUser;
      accessToken: string;
      refreshToken?: string | undefined;
    }
  | undefined
> {
  const { platformConfig, profile, ...opts } = lookup;
  const { userKey, userEntry } = findUserEntry(config, user, platformConfig, opts);
  if (!userEntry) return undefined;
  const tokens = await resolveTokens(userEntry, userKey, user, loginFailureFor(profile));
  return { userEntry, ...tokens };
}

function updateUserReferences(config: PfConfig, fromUser: string, toUser: string) {
  if (fromUser === toUser) return;
  if (config.current_user === fromUser) {
    config.current_user = toUser;
  }
  for (const profile of Object.values(config.profiles)) {
    if (profile?.user === fromUser) {
      profile.user = toUser;
    }
  }
}

/**
 * Remove a legacy alias after a canonical user ID has been written.
 * @param config - Platform config
 * @param legacyUser - Previous user key
 * @param canonicalUser - Canonical user key
 * @param platformConfig - Platform settings for scoped token storage
 */
export async function removeLegacyUserAlias(
  config: PfConfig,
  legacyUser: string,
  canonicalUser: string,
  platformConfig?: PlatformClientConfig,
): Promise<void> {
  if (legacyUser === canonicalUser) return;
  updateUserReferences(config, legacyUser, canonicalUser);
  const canonicalKey = platformUserKey(canonicalUser, platformConfig);
  const scopedLegacyKey = platformUserKey(legacyUser, platformConfig);
  await removeUserAlias(config, scopedLegacyKey, canonicalKey, { carryExtraFields: true });
  const legacyKeyServesThisPlatform = canUseLegacyUserKey(getPlatformBaseUrl(platformConfig));
  await removeUserAlias(config, legacyUser, canonicalKey, {
    carryExtraFields: legacyKeyServesThisPlatform,
  });
}

function shouldResolveSubjectOnRefresh(user: string, userEntry: PfUser): boolean {
  return Boolean(userEntry.email || inferEmailFromUserId(user));
}

/**
 * Run a callback while holding the lock on the platform config file, which token refresh
 * and logout take while they read and write stored tokens.
 * @param fn - Callback to run while holding the lock
 * @param options - Lock options
 * @returns The callback's result
 */
export async function withPlatformConfigLock<T>(
  fn: () => Promise<T>,
  options?: ConfigLockOptions,
): Promise<T> {
  return await withConfigLock(`${requirePlatformConfigFile()}.lock`, fn, options);
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const EARLY_REFRESH_LOCK_TIMEOUT_MS = 2_000;
const MIN_USABLE_TOKEN_LIFETIME_MS = 10_000;

type LatestToken = { accessToken: string; user: string };
type ResolvedToken = LatestToken & { expiresAt: number; refreshable: boolean };
type LoginFailure = (code: CLIErrorCode, message: string, suggestion: string) => Error;
type StoredToken = {
  userKey: string;
  configUser: string;
  entry: PfUser;
  tokens: UserTokens;
};
type TokenRequest = {
  config: PfConfig;
  user: string;
  platformConfig?: PlatformClientConfig | undefined;
  profile?: string | undefined;
  /** A token the Platform rejected; a stored token equal to it counts as expired. */
  rejectedToken?: string | undefined;
  /** Stops the wait for the config file, and the wait for a refresh, which goes on. */
  signal?: AbortSignal | undefined;
};

function expiresWithin(expiresAt: number, marginMs: number): boolean {
  const remainingMs = expiresAt - Date.now();
  return Number.isNaN(remainingMs) || remainingMs <= marginMs;
}

function isExpired(stored: StoredToken, rejectedToken?: string): boolean {
  return (
    stored.tokens.accessToken === rejectedToken ||
    expiresWithin(Date.parse(stored.entry.token_expires_at), MIN_USABLE_TOKEN_LIFETIME_MS)
  );
}

function isDueForRefresh(stored: StoredToken, rejectedToken?: string): boolean {
  return (
    isExpired(stored, rejectedToken) ||
    (Boolean(stored.tokens.refreshToken) &&
      expiresWithin(Date.parse(stored.entry.token_expires_at), TOKEN_REFRESH_MARGIN_MS))
  );
}

async function readStoredToken(
  config: PfConfig,
  user: string,
  platformConfig: PlatformClientConfig | undefined,
  loginFailure: LoginFailure,
): Promise<StoredToken> {
  const { userKey, userEntry } = findUserEntry(config, user, platformConfig);
  if (!userEntry) {
    throw loginFailure(
      "AUTH_USER_NOT_FOUND",
      `User "${user}" not found.`,
      "Verify the selected user and use the original login method (browser or --machine-user) on the same platform.",
    );
  }
  return {
    userKey,
    configUser: userFromPlatformUserKey(userKey, platformConfig),
    entry: userEntry,
    tokens: await resolveTokens(userEntry, userKey, user, loginFailure),
  };
}

function useStoredToken(
  stored: StoredToken,
  platformConfig: PlatformClientConfig | undefined,
): ResolvedToken {
  rememberPlatformConfigForToken(stored.tokens.accessToken, platformConfig);
  return {
    accessToken: stored.tokens.accessToken,
    user: stored.configUser,
    expiresAt: Date.parse(stored.entry.token_expires_at),
    refreshable: Boolean(stored.tokens.refreshToken),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function replaceContents(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (isRecord(current) && isRecord(value)) {
      replaceContents(current, value);
    } else {
      target[key] = value;
    }
  }
}

/**
 * Fetch the latest access token, refreshing it when it expires within five minutes.
 * A refresh rereads the stored config under {@link withPlatformConfigLock} and uses a token
 * another process stored in the meantime instead of refreshing again. Until the current token
 * expires, a refresh that fails or would wait for another process falls back to it.
 * @param config - Platform config; replaced in place with the stored config when a refresh was needed
 * @param user - User identifier
 * @param options - Platform connection settings, the profile for login recovery, and the signal
 *   that stops the waits
 * @returns Latest access token and the canonical user ID it is stored under
 *   (the resolved subject when a legacy email key was migrated during refresh,
 *   otherwise the matching config user)
 */
export async function fetchLatestToken(
  config: PfConfig,
  user: string,
  options: FetchLatestTokenOptions = {},
): Promise<LatestToken> {
  const latest = await resolveLatestToken({ config, user, ...options });
  return { accessToken: latest.accessToken, user: latest.user };
}

/** How {@link fetchLatestToken} finds and waits for the token. */
export interface FetchLatestTokenOptions {
  platformConfig?: PlatformClientConfig | undefined;
  profile?: string | undefined;
  signal?: AbortSignal | undefined;
}

function loginFailureFor(profile: string | undefined): LoginFailure {
  return (code, message, suggestion) =>
    CLIError({
      code,
      message,
      suggestion,
      next: { command: "tailor", args: ["login", ...recoveryContextArgs({ profile }), "--help"] },
      context: { profile: profile ?? null },
    });
}

function tokenExpiredError(loginFailure: LoginFailure): Error {
  return loginFailure(
    "AUTH_TOKEN_EXPIRED",
    "Token expired.",
    "Use the original login method (browser or --machine-user) to authenticate again on the same platform.",
  );
}

const refreshesInFlight = new Set<Promise<void>>();

function trackRefresh<T>(refresh: Promise<T>): Promise<T> {
  const tracked = refresh.then(
    () => {},
    () => {},
  );
  refreshesInFlight.add(tracked);
  void tracked.then(() => refreshesInFlight.delete(tracked));
  return refresh;
}

/**
 * Wait until every login refresh that is running in this thread has stored its new token. The
 * refreshes are tracked per thread, so a program that runs commands in a worker thread has to
 * call this in that worker, not in the thread that started it. Call it before stopping that
 * thread or exiting, because a refresh token that was sent but not stored can no longer be used
 * and the saved login stops working.
 *
 * **Beta:** This API may change in future releases.
 * @param options - The signal that stops the wait; the refreshes go on
 * @returns Resolves once no refresh is running in this thread
 */
export async function settleCredentialRefreshes(
  options: SettleCredentialRefreshesOptions = {},
): Promise<void> {
  while (refreshesInFlight.size > 0) {
    await untilAborted(Promise.all(refreshesInFlight), options.signal);
  }
}

/**
 * How {@link settleCredentialRefreshes} waits.
 *
 * **Beta:** This API may change in future releases.
 */
export interface SettleCredentialRefreshesOptions {
  /** Stops the wait, rejecting with the signal's reason; the refreshes go on. */
  signal?: AbortSignal | undefined;
}

async function resolveLatestToken(request: TokenRequest): Promise<ResolvedToken> {
  const { config, user, platformConfig, profile, rejectedToken, signal } = request;
  const loginFailure = loginFailureFor(profile);
  const stored = await readStoredToken(config, user, platformConfig, loginFailure);
  if (!isDueForRefresh(stored, rejectedToken)) return useStoredToken(stored, platformConfig);

  const expired = isExpired(stored, rejectedToken);
  try {
    const refresh = trackRefresh(
      withPlatformConfigLock(
        async () => {
          const latest = await readPlatformConfig();
          try {
            return await refreshStoredToken({ ...request, config: latest }, loginFailure);
          } finally {
            replaceContents(config, latest);
          }
        },
        { ...(expired ? {} : { timeoutMs: EARLY_REFRESH_LOCK_TIMEOUT_MS }), signal },
      ),
    );
    return await untilAborted(refresh, signal);
  } catch (error) {
    if (expired || !isConfigLockTimeout(error)) throw error;
    if (isExpired(stored, rejectedToken)) return await resolveLatestToken(request);
    logger.debug("Another tailor command is refreshing the token; using the current token.");
    return useStoredToken(stored, platformConfig);
  }
}

async function refreshStoredToken(
  request: TokenRequest,
  loginFailure: LoginFailure,
): Promise<ResolvedToken> {
  const { config, user, platformConfig, rejectedToken } = request;
  const stored = await readStoredToken(config, user, platformConfig, loginFailure);
  if (!isDueForRefresh(stored, rejectedToken)) return useStoredToken(stored, platformConfig);

  const { userKey: storedUser, configUser: storedConfigUser, entry: userEntry, tokens } = stored;
  if (!tokens.refreshToken) throw tokenExpiredError(loginFailure);

  request.signal?.throwIfAborted();
  const client = initOAuth2Client(platformConfig);
  // The client keeps a failed lookup, which refreshToken() then reports.
  await client.getEndpoint("tokenEndpoint").catch(() => undefined);
  request.signal?.throwIfAborted();
  let resp;
  try {
    resp = await client.refreshToken({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: Date.parse(userEntry.token_expires_at),
    });
  } catch (error) {
    if (!isExpired(stored, rejectedToken)) {
      logger.debug(`Failed to refresh a token that has not expired yet: ${String(error)}`);
      return useStoredToken(stored, platformConfig);
    }
    throw loginFailure(
      "AUTH_TOKEN_REFRESH_FAILED",
      "Failed to refresh token. Your session may have expired.",
      "Check network connectivity and platform availability, then use the original login method (browser or --machine-user) on the same platform if needed.",
    );
  }
  registerTokenSecrets({
    accessToken: resp.accessToken,
    refreshToken: resp.refreshToken ?? undefined,
  });

  const refreshedTokens = {
    accessToken: resp.accessToken,
    refreshToken: resp.refreshToken ?? tokens.refreshToken,
  };
  const newExpiresAt = new Date(
    assertDefined(resp.expiresAt, "token refresh response missing expiresAt"),
  ).toISOString();
  const previousEmail =
    userEntry.email ?? inferEmailFromUserId(user) ?? inferEmailFromUserId(storedConfigUser);

  // Store before any other request: the refresh token just sent is already invalid.
  await saveUserTokens(config, storedConfigUser, refreshedTokens, newExpiresAt, {
    platformConfig,
    email: previousEmail,
  });
  writePlatformConfig(config);

  let resolvedUser = storedConfigUser;
  let email = previousEmail;
  if (
    shouldResolveSubjectOnRefresh(user, userEntry) ||
    shouldResolveSubjectOnRefresh(storedConfigUser, userEntry)
  ) {
    try {
      const userInfo = await fetchUserInfo(resp.accessToken, platformConfig);
      resolvedUser = userInfo.sub;
      email = userInfo.email;
    } catch (error) {
      logger.debug(`Failed to resolve refreshed token user info: ${String(error)}`);
    }
  }

  if (resolvedUser !== storedConfigUser || email !== previousEmail) {
    await saveUserTokens(config, resolvedUser, refreshedTokens, newExpiresAt, {
      platformConfig,
      email,
    });
  }
  await removeLegacyUserAlias(config, user, resolvedUser, platformConfig);
  await removeUserAlias(config, storedUser, platformUserKey(resolvedUser, platformConfig), {
    carryExtraFields: true,
  });
  if (previousEmail && email && previousEmail !== email) {
    const notice = `Updated local user email from "${previousEmail}" to "${email}".`;
    if (globalArgsApplied()) logger.info(notice);
    else logger.debug(notice);
  }
  writePlatformConfig(config);
  rememberPlatformConfigForToken(resp.accessToken, platformConfig);
  return {
    accessToken: resp.accessToken,
    user: resolvedUser,
    expiresAt: Date.parse(newExpiresAt),
    refreshable: true,
  };
}

const RENEWAL_RETRY_INTERVAL_MS = 30_000;
const FORCED_RENEWAL_INTERVAL_MS = 60_000;

type StoredTokenSourceInit = {
  token: ResolvedToken;
  platformConfig?: PlatformClientConfig | undefined;
  profile?: string | undefined;
};

/**
 * Keep the token of a browser login usable for a long-running command. It renews only inside
 * a request, never on a timer, so the process cannot exit before a new token is stored.
 * @param init - Token to start from and the login it belongs to
 * @returns Source for the Operator client
 */
function createStoredTokenSource(init: StoredTokenSourceInit): AccessTokenSource {
  let { accessToken, expiresAt, user } = init.token;
  let renewal: Promise<void> | undefined;
  let renewalError: Error | undefined;
  let retryAt = 0;
  let renewedAt = -Infinity;
  let forcedAt = -Infinity;
  let lastRejected: string | undefined;

  const isUsable = () => !expiresWithin(expiresAt, MIN_USABLE_TOKEN_LIFETIME_MS);
  const isDue = () =>
    expiresWithin(expiresAt, TOKEN_REFRESH_MARGIN_MS) && (!isUsable() || Date.now() >= retryAt);

  const renew = (rejectedToken?: string) =>
    (renewal ??= (async () => {
      try {
        const latest = await resolveLatestToken({
          config: await readPlatformConfig(),
          user,
          platformConfig: init.platformConfig,
          profile: init.profile,
          rejectedToken,
        });
        renewalError = undefined;
        const replacesRejected =
          rejectedToken !== undefined && latest.accessToken !== rejectedToken;
        if (latest.expiresAt > expiresAt || replacesRejected) {
          ({ accessToken, expiresAt, user } = latest);
          renewedAt = Date.now();
          registerAccessTokenSource(accessToken, source);
        } else {
          retryAt = Date.now() + RENEWAL_RETRY_INTERVAL_MS;
        }
      } catch (error) {
        renewalError = toError(error);
        retryAt = Date.now() + RENEWAL_RETRY_INTERVAL_MS;
        logger.debug(`Failed to renew the access token: ${String(error)}`);
      } finally {
        renewal = undefined;
      }
    })());

  const source: AccessTokenSource = {
    async current() {
      if (renewal && accessToken === lastRejected) await renewal;
      if (!isDue() || (renewal && isUsable())) return accessToken;
      await renew();
      if (!isUsable()) throw renewalError ?? tokenExpiredError(loginFailureFor(init.profile));
      return accessToken;
    },
    async replaceRejected(rejected) {
      if (accessToken !== rejected) return accessToken;
      lastRejected = rejected;
      while (renewal) await renewal;
      if (accessToken !== rejected) return accessToken;
      if (Date.now() - Math.max(renewedAt, forcedAt) < FORCED_RENEWAL_INTERVAL_MS) return undefined;
      forcedAt = Date.now();
      await renew(rejected);
      return accessToken === rejected ? undefined : accessToken;
    },
  };
  return source;
}
