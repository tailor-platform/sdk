import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { locationIds, recoveryContextArgs } from "#/cli/shared/args";
import {
  getOAuth2ClientId,
  getPlatformBaseUrl,
  initOperatorClient,
  isDefaultPlatform,
  normalizeBaseUrl,
  type OperatorClient,
  type PlatformClientConfig,
} from "#/cli/shared/client";
import { defineAppCommand } from "#/cli/shared/command";
import {
  loadAccessToken,
  loadPlatformClientConfig,
  loadUserWorkspaceDefaults,
  platformConfigFromProfile,
  readEnvironmentToken,
  readPlatformConfig,
  resolveConfigUser,
  writePlatformConfig,
  type UserWorkspaceDefaults,
} from "#/cli/shared/context";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/shared/error-diagnostics";
import { CLIError } from "#/cli/shared/errors";
import { logger } from "#/cli/shared/logger";
import { parseOptions } from "#/cli/shared/parse-options";
import { profileNameSchema } from "#/cli/shared/profile-name";
import { assertWritable } from "#/cli/shared/readonly-guard";
import { workspaceNameSchema } from "#/cli/shared/workspace-name";
import { assertDefined } from "#/utils/assert";
import ml from "#/utils/multiline";
import { omitUndefined } from "#/utils/omit-undefined";
import { parseAge, ttlArg, ttlLimit } from "./age";
import { recordedExpiresAt, writeWorkspaceExpiry } from "./expiry";
import { KNOWN_WORKSPACE_REGIONS } from "./regions";
import {
  workspaceDisplayName,
  workspaceInfoWithFolderName,
  workspaceNameTransformer,
  type WorkspaceInfo,
} from "./transform";
import type { ProfileInfo } from "../profile/types";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

/**
 * Schema for workspace creation options
 * - name: 3-63 chars, lowercase alphanumeric and hyphens, cannot start/end with hyphen
 * - organizationId, folderId: optional UUIDs
 */
// strip unknown keys
const createWorkspaceOptionsSchema = z.object({
  name: workspaceNameSchema,
  region: z.string(),
  deleteProtection: z.boolean().optional(),
  organizationId: z.uuid().optional(),
  folderId: z.uuid().optional(),
  ttl: ttlArg.optional(),
  profile: profileNameSchema.optional(),
});

export type CreateWorkspaceOptions = z.input<typeof createWorkspaceOptionsSchema>;
export type ValidatedCreateWorkspaceOptions = z.output<typeof createWorkspaceOptionsSchema>;

type WorkspaceCreationLocationOptions = Pick<
  CreateWorkspaceOptions,
  "organizationId" | "folderId" | "profile"
>;

/**
 * Resolve the location for a new workspace. Either explicit ID replaces both user defaults.
 * @param options - Location and authentication profile
 * @returns Resolved location and the user defaults used, if any
 */
export async function resolveWorkspaceCreationLocation(options: WorkspaceCreationLocationOptions) {
  const defaults =
    options.organizationId !== undefined || options.folderId !== undefined
      ? undefined
      : await loadUserWorkspaceDefaults({ profile: options.profile });
  return {
    organizationId: defaults ? defaults.organizationId : options.organizationId,
    folderId: defaults ? defaults.folderId : options.folderId,
    defaults,
  };
}

/** A created workspace, plus how recording its prune expiry went when one was requested. */
export type CreatedWorkspaceInfo = WorkspaceInfo & { ttl?: TtlWriteResult | undefined };

const validateRegion = async (region: string, client: OperatorClient) => {
  const availableRegions = await client.listAvailableWorkspaceRegions({});
  if (!availableRegions.regions.includes(region)) {
    throw CLIError({
      code: "WORKSPACE_REGION_INVALID",
      message: `Region must be one of: ${availableRegions.regions.join(", ")}.`,
      command: "workspace create",
    });
  }
};

function profilePlatformSettings(platformConfig?: PlatformClientConfig) {
  const hasOAuth2ClientId =
    platformConfig?.oauth2ClientId || process.env.TAILOR_PLATFORM_OAUTH2_CLIENT_ID;
  // Not getConsoleBaseUrl(): it prefers a URL inferred from platform_url over TAILOR_PLATFORM_CONSOLE_URL.
  const explicitConsoleUrl = platformConfig?.consoleUrl ?? process.env.TAILOR_PLATFORM_CONSOLE_URL;

  return {
    ...(isDefaultPlatform(platformConfig)
      ? {}
      : { platform_url: getPlatformBaseUrl(platformConfig) }),
    ...(hasOAuth2ClientId ? { oauth2_client_id: getOAuth2ClientId(platformConfig) } : {}),
    ...(explicitConsoleUrl ? { console_url: normalizeBaseUrl(explicitConsoleUrl) } : {}),
  };
}

/**
 * Create a new workspace with the given options. Every workspace belongs to an organization.
 * When neither location ID is provided, use the selected user's defaults unless an environment
 * token is set. Throws `WORKSPACE_ORGANIZATION_REQUIRED` before contacting the Platform when no
 * organization is resolved.
 * @param options - Workspace creation options
 * @returns Created workspace info
 */
export async function createWorkspace(
  options: CreateWorkspaceOptions,
): Promise<CreatedWorkspaceInfo> {
  const { client, validated } = await prepareWorkspaceCreation(options);
  return createValidatedWorkspaceWithClient(client, validated);
}

type PreparedWorkspaceCreation = {
  client: OperatorClient;
  validated: ValidatedCreateWorkspaceOptions;
  defaults?: UserWorkspaceDefaults | undefined;
};

async function prepareWorkspaceCreation(
  options: CreateWorkspaceOptions,
): Promise<PreparedWorkspaceCreation> {
  const provided = parseCreateWorkspaceOptions(options);
  const { organizationId, folderId, defaults } = await resolveWorkspaceCreationLocation(provided);
  const validated = validateCreateWorkspaceOptions({ ...provided, organizationId, folderId });
  const accessToken = await loadAccessToken({ profile: validated.profile });
  const platformConfig = await loadPlatformClientConfig({ profile: validated.profile });
  const client = await initOperatorClient(accessToken, platformConfig);
  await validateRegion(validated.region, client);
  return { client, validated, defaults };
}

/**
 * Create a workspace after its local options and region have been validated.
 * @param client - Authenticated Operator client
 * @param options - Validated workspace creation options
 * @returns Created workspace info
 */
export async function createValidatedWorkspaceWithClient(
  client: OperatorClient,
  options: ValidatedCreateWorkspaceOptions,
): Promise<CreatedWorkspaceInfo> {
  // Create workspace
  const resp = await client.createWorkspace(
    omitUndefined({
      workspaceName: options.name,
      workspaceRegion: options.region,
      deleteProtection: options.deleteProtection ?? false,
      organizationId: options.organizationId,
      folderId: options.folderId,
    }),
  );

  const workspace = assertDefined(resp.workspace, "createWorkspace response missing workspace");
  const ttl =
    options.ttl === undefined
      ? undefined
      : await recordTtl(client, workspace.id, options.ttl, workspace.createTime);

  const info = await workspaceInfoWithFolderName(client, workspace);
  return ttl ? { ...info, ttl } : info;
}

/** Outcome of recording a created workspace's prune expiry. */
export type TtlWriteResult =
  | { state: "written"; expiresAt: Date }
  | { state: "unconfirmed"; expiresAt: Date; requested: string; message: string };

/**
 * Record when a freshly created workspace becomes prunable.
 *
 * The expiry is anchored to the platform's own `createTime` so the creating
 * machine's clock cannot shift it, and stored as an absolute instant so a
 * later change to `createTime` cannot reinterpret it. When the platform
 * reports no `createTime`, the local clock stands in.
 *
 * A failed write is tried once more. That attempt reads the labels first, so
 * it also confirms a first write that landed despite reporting an error.
 *
 * The workspace already exists by the time this runs, so a failure is
 * returned rather than thrown: the caller still has a workspace to report and
 * a profile to create, and its recovery step is `workspace ttl set`, not
 * creating the workspace again.
 * @param client - Authenticated Operator client
 * @param workspaceId - Created workspace ID
 * @param ttl - Duration after creation, such as `24h`
 * @param createTime - Creation time reported by the platform
 * @returns Whether the expiry is known to have been recorded
 */
async function recordTtl(
  client: OperatorClient,
  workspaceId: string,
  ttl: string,
  createTime: Timestamp | undefined,
): Promise<TtlWriteResult> {
  const createdAt = createTime ? timestampDate(createTime) : new Date();
  const expiresAt = recordedExpiresAt(new Date(createdAt.getTime() + parseAge(ttl)));
  const write = () => writeWorkspaceExpiry(client, workspaceId, expiresAt);
  try {
    await write().catch(() => write());
    return { state: "written", expiresAt };
  } catch (error) {
    // The write may still have landed on the platform, so this reports an
    // unconfirmed expiry rather than asserting the workspace records none.
    return {
      state: "unconfirmed",
      expiresAt,
      requested: ttl,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Describe how recording the expiry went, for `--json` output.
 * @param ttl - Outcome of recording the expiry
 * @returns The output's `ttl` field
 */
function ttlOutput(ttl: TtlWriteResult) {
  const expiresAt = ttl.expiresAt.toISOString();
  return ttl.state === "written"
    ? { state: ttl.state, expiresAt }
    : { state: ttl.state, requestedExpiresAt: expiresAt };
}

function parseCreateWorkspaceOptions(
  options: CreateWorkspaceOptions,
): ValidatedCreateWorkspaceOptions {
  const validated = parseOptions(createWorkspaceOptionsSchema, options);
  if (validated.folderId !== undefined && validated.organizationId === undefined) {
    throw CLIError({
      code: "WORKSPACE_FOLDER_WITHOUT_ORGANIZATION",
      message: "A folder ID requires an organization ID.",
      suggestion: "Give the organization that owns the folder as well.",
    });
  }
  return validated;
}

/**
 * Validate workspace creation options without making API calls. Call it once the
 * user defaults have been applied, since every workspace needs an organization.
 * @param options - Workspace creation options
 * @returns Validated workspace creation options
 */
export function validateCreateWorkspaceOptions(
  options: CreateWorkspaceOptions,
): ValidatedCreateWorkspaceOptions {
  const validated = parseCreateWorkspaceOptions(options);
  if (validated.organizationId === undefined) {
    throw CLIError({
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
      message: "A workspace must be created in an organization.",
      // User defaults are not read while an environment token is set, so only point at them otherwise.
      suggestion: readEnvironmentToken()
        ? "Pass --organization-id or set TAILOR_PLATFORM_ORGANIZATION_ID."
        : "Pass --organization-id (or set TAILOR_PLATFORM_ORGANIZATION_ID), or set a default organization with `tailor user update --default-organization-id`.",
    });
  }
  return validated;
}

function describeUserDefaults(defaults: UserWorkspaceDefaults): string {
  return defaults.folderId
    ? `folder ${defaults.folderId} in organization ${defaults.organizationId}`
    : `organization ${defaults.organizationId}`;
}

/**
 * Log that a new workspace is about to be created in the user's default location.
 * @param defaults - User defaults applied to this run
 */
export function announceUserDefaults(defaults: UserWorkspaceDefaults): void {
  logger.info(
    `Creating the workspace in ${describeUserDefaults(defaults)}, the default set by \`tailor user update\`.`,
  );
}

/**
 * Name the user defaults a run targeted, for suggestions on failures they shaped.
 * @param defaults - User defaults applied to this run
 * @returns Sentence naming the default location
 */
export function userDefaultsTarget(defaults: UserWorkspaceDefaults): string {
  return `This run targeted ${describeUserDefaults(defaults)}, the default set by \`tailor user update\`.`;
}

/**
 * Error context fields for the user defaults a run targeted.
 * @param defaults - User defaults applied to this run
 * @returns Default organization and folder IDs
 */
export function userDefaultsContext(defaults: UserWorkspaceDefaults) {
  return {
    defaultOrganizationId: defaults.organizationId,
    defaultFolderId: defaults.folderId ?? null,
  };
}

/**
 * Point a NotFound or PermissionDenied creation failure at the user defaults it targeted.
 * @param error - Workspace creation failure
 * @param defaults - User defaults applied to this run
 */
export function pointAtUserDefaults(error: unknown, defaults: UserWorkspaceDefaults): void {
  if (
    error instanceof ConnectError &&
    (error.code === Code.NotFound || error.code === Code.PermissionDenied)
  ) {
    withErrorDiagnostics(error, {
      suggestion: `${userDefaultsTarget(defaults)} Check that it exists and that this user can create workspaces there, or pass --organization-id (and --folder-id) to choose another location.`,
      context: {
        ...getErrorDiagnostics(error).context,
        ...userDefaultsContext(defaults),
      },
    });
  }
}

export { validateWorkspaceName } from "#/cli/shared/workspace-name";

export const createCommand = defineAppCommand({
  name: "create",
  description: "Create a new Tailor Platform workspace.",
  notes: ml`
    Every workspace belongs to an organization. Without --organization-id and --folder-id, on the command line or through TAILOR_PLATFORM_ORGANIZATION_ID / TAILOR_PLATFORM_FOLDER_ID, the workspace is created in the default organization and folder that the logged-in user set with \`user update\`, unless TAILOR_PLATFORM_TOKEN is set. When none of these gives an organization, the command fails. Giving either option replaces both defaults, and --folder-id requires --organization-id.

    Command-line options take precedence over TAILOR_PLATFORM_ORGANIZATION_ID and TAILOR_PLATFORM_FOLDER_ID, including values loaded by --env-file. An empty value of either variable is treated as not given.

    When --ttl is given but the expiry cannot be confirmed, the command still prints the created workspace, then fails with WORKSPACE_TTL_WRITE_FAILED. With --json, the printed \`ttl.state\` is then \`unconfirmed\` instead of \`written\`, so a script can read the workspace ID and record the expiry again with \`workspace ttl set\`.
  `,
  args: z.strictObject({
    // createWorkspace() re-applies this schema for programmatic callers; here it
    // fails --name during option parsing, before any Platform request.
    name: arg(workspaceNameSchema, {
      alias: "n",
      description: "Workspace name",
    }),
    region: arg(z.string(), {
      alias: "r",
      description: `Workspace region (${KNOWN_WORKSPACE_REGIONS.join(", ")})`,
    }),
    "delete-protection": arg(z.boolean().default(false), {
      alias: "d",
      description: "Enable delete protection",
    }),
    "organization-id": arg(z.string().optional(), {
      alias: "o",
      description: "Organization ID to workspace associate with",
      env: "TAILOR_PLATFORM_ORGANIZATION_ID",
    }),
    "folder-id": arg(z.string().optional(), {
      alias: "f",
      description: "Folder ID to workspace associate with",
      env: "TAILOR_PLATFORM_FOLDER_ID",
    }),
    ttl: arg(ttlArg.optional(), {
      description: `Record on the workspace itself when it becomes prunable, such as 30m, 24h, or 7d (${ttlLimit}). \`workspace prune --expired\` deletes it once that has passed`,
    }),
    "profile-name": arg(z.string().optional(), {
      alias: "p",
      description: "Profile name to create",
    }),
    profile: arg(profileNameSchema.optional(), {
      description: "Workspace profile used for authentication and Platform selection",
      env: "TAILOR_PLATFORM_PROFILE",
    }),
    "profile-user": arg(z.string().optional(), {
      description:
        "User email address or machine user client ID for the profile (defaults to current user)",
    }),
    permission: arg(z.enum(["write", "read"]).default("write"), {
      description:
        "Profile permission (requires --profile-name). 'read' blocks all write commands while the profile is active.",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const profileName = args["profile-name"];
    let profileSetup:
      | {
          name: string;
          user: string;
          platformSettings: ReturnType<typeof profilePlatformSettings>;
        }
      | undefined;
    if (profileName) {
      const config = await readPlatformConfig();
      if (config.profiles[profileName]) {
        throw CLIError({
          code: "PROFILE_EXISTS",
          message: `Profile "${profileName}" already exists.`,
        });
      }

      const activeProfileName = args.profile;
      const activeProfileEntry = activeProfileName ? config.profiles[activeProfileName] : undefined;
      const platformConfig = activeProfileEntry
        ? platformConfigFromProfile(activeProfileEntry)
        : undefined;
      const profileUser = args["profile-user"] || activeProfileEntry?.user || config.current_user;
      if (!profileUser) {
        throw CLIError({
          code: "USER_NOT_SET",
          message: "Current user not found.",
          suggestion: "Log in or specify --profile-user to create a profile.",
          command: "workspace create",
        });
      }

      const resolvedProfileUser = resolveConfigUser(config, profileUser, platformConfig);
      if (!resolvedProfileUser) {
        throw CLIError({
          code: "USER_NOT_FOUND",
          message: `User "${profileUser}" not found.`,
          suggestion: "Verify the user name and log in.",
          next: {
            command: "tailor",
            args: ["login", ...recoveryContextArgs({ profile: activeProfileName })],
          },
        });
      }
      profileSetup = {
        name: profileName,
        user: resolvedProfileUser,
        platformSettings: profilePlatformSettings(platformConfig),
      };
    }

    const { client, validated, defaults } = await prepareWorkspaceCreation({
      name: args.name,
      region: args.region,
      deleteProtection: args["delete-protection"],
      ...locationIds(args),
      ttl: args.ttl,
      profile: args.profile,
    });
    let workspace: CreatedWorkspaceInfo;
    try {
      if (defaults && !args.json) announceUserDefaults(defaults);
      workspace = await createValidatedWorkspaceWithClient(client, validated);
    } catch (error) {
      if (defaults) pointAtUserDefaults(error, defaults);
      throw error;
    }

    let profileInfo: ProfileInfo | undefined;
    if (profileSetup) {
      const config = await readPlatformConfig();
      const platformSettings = profileSetup.platformSettings;
      config.profiles[profileSetup.name] = {
        user: profileSetup.user,
        workspace_id: workspace.id,
        ...(args.permission === "read" ? { readonly: true } : {}),
        ...platformSettings,
      };
      writePlatformConfig(config);
      profileInfo = {
        name: profileSetup.name,
        user: profileSetup.user,
        workspaceId: workspace.id,
        permission: args.permission,
        ...(platformSettings.platform_url ? { platformUrl: platformSettings.platform_url } : {}),
        ...(platformSettings.oauth2_client_id
          ? { oauth2ClientId: platformSettings.oauth2_client_id }
          : {}),
        ...(platformSettings.console_url ? { consoleUrl: platformSettings.console_url } : {}),
      };

      if (!args.json) {
        logger.success(`Profile "${profileSetup.name}" created successfully.`);
      }
    }

    const { ttl, ...workspaceOutput } = workspace;
    if (!args.json) {
      logger.success(`Workspace "${workspaceDisplayName(workspace)}" created successfully.`);
      if (ttl?.state === "written") {
        logger.info(`Workspace becomes prunable at ${ttl.expiresAt.toISOString()}.`);
      }
    }

    if (args.json) {
      logger.out({
        ...workspaceOutput,
        ...(ttl ? { ttl: ttlOutput(ttl) } : {}),
        ...(profileInfo ? { profile: profileInfo } : {}),
      });
    } else {
      logger.out(workspaceOutput, {
        display: { name: workspaceNameTransformer, folderName: null },
      });
      if (profileInfo) {
        logger.out("Profile:");
        logger.out(profileInfo);
      }
    }

    if (ttl?.state === "unconfirmed") {
      throw CLIError({
        code: "WORKSPACE_TTL_WRITE_FAILED",
        message: `Workspace "${workspaceDisplayName(workspace)}" was created, but --ttl could not be confirmed: ${ttl.message}`,
        details:
          "The workspace exists. Whether it records the expiry is unknown — the write may have landed. Set the expiry again to be sure.",
        context: {
          workspaceId: workspace.id,
          requestedExpiresAt: ttl.expiresAt.toISOString(),
          ...(profileInfo ? { profileCreated: profileInfo.name } : {}),
        },
        next: {
          command: "tailor",
          args: [
            "workspace",
            "ttl",
            "set",
            "--ttl",
            ttl.requested,
            ...recoveryContextArgs({ workspaceId: workspace.id, profile: args.profile }),
          ],
        },
      });
    }
  },
});
