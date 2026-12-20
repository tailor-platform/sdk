import { arg } from "@politty/zod";
import { z } from "zod";
import { locationIds, recoveryContextArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { readStringEnv } from "#/cli/args/env-vars";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import {
  getOAuth2ClientId,
  getPlatformBaseUrl,
  isDefaultPlatform,
  normalizeBaseUrl,
  type PlatformClientConfig,
} from "#/cli/platform/client";
import {
  canSaveProfileName,
  platformConfigFromProfile,
  readPlatformConfig,
  resolveConfigUser,
  writePlatformConfig,
} from "#/cli/platform/context";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { ttlArg, ttlLimit } from "#/cli/workspace/age";
import {
  type TtlWriteResult,
  announceUserDefaults,
  pointAtUserDefaults,
  runWorkspaceCreation,
} from "#/cli/workspace/create";
import { profileNameSchema } from "#/cli/workspace/profile-name";
import { KNOWN_WORKSPACE_REGIONS } from "#/cli/workspace/regions";
import { workspaceDisplayName, workspaceNameTransformer } from "#/cli/workspace/transform";
import { workspaceNameSchema } from "#/cli/workspace/workspace-name";
import ml from "#/utils/multiline";
import type { ProfileInfo } from "#/cli/profile/types";

function profilePlatformSettings(platformConfig?: PlatformClientConfig) {
  const hasOAuth2ClientId =
    platformConfig?.oauth2ClientId || readStringEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID");
  // Not getConsoleBaseUrl(): it prefers a URL inferred from platform_url over TAILOR_PLATFORM_CONSOLE_URL.
  const explicitConsoleUrl =
    platformConfig?.consoleUrl ?? readStringEnv("TAILOR_PLATFORM_CONSOLE_URL");

  return {
    ...(isDefaultPlatform(platformConfig)
      ? {}
      : { platform_url: getPlatformBaseUrl(platformConfig) }),
    ...(hasOAuth2ClientId ? { oauth2_client_id: getOAuth2ClientId(platformConfig) } : {}),
    ...(explicitConsoleUrl ? { console_url: normalizeBaseUrl(explicitConsoleUrl) } : {}),
  };
}

type ProfileUserOptions = {
  profile?: string | undefined;
  "profile-user"?: string | undefined;
};

/**
 * Find the user a new profile is created for and the key its login is stored under.
 * @param config - Platform config
 * @param options - Active profile and the user given for the new profile
 * @returns The requested user, its config user key when it is logged in, and the active profile's platform
 */
function selectProfileUser(
  config: Awaited<ReturnType<typeof readPlatformConfig>>,
  options: ProfileUserOptions,
) {
  const activeProfileEntry = options.profile ? config.profiles[options.profile] : undefined;
  const platformConfig = activeProfileEntry
    ? platformConfigFromProfile(activeProfileEntry)
    : undefined;
  const requested = options["profile-user"] || activeProfileEntry?.user || config.current_user;
  return {
    requested,
    resolved: requested ? resolveConfigUser(config, requested, platformConfig) : undefined,
    platformConfig,
  };
}

type ProfileSetup = {
  name: string;
  user: string;
  /** Whether the profile's user is the login the command creates the workspace with. */
  authenticates: boolean;
  platformConfig: PlatformClientConfig | undefined;
  platformSettings: ReturnType<typeof profilePlatformSettings>;
};

/**
 * Find the key the profile's user is stored under once the workspace is created. Creating the
 * workspace may have refreshed the login it ran with and moved that login to another key.
 * @param config - Platform config read after the workspace was created
 * @param setup - The profile's user as selected before the workspace was created
 * @param activeProfile - Profile the command ran with
 * @returns Config user key to save in the profile
 */
function profileUserAfterCreation(
  config: Awaited<ReturnType<typeof readPlatformConfig>>,
  setup: ProfileSetup,
  activeProfile: string | undefined,
): string {
  const stored = resolveConfigUser(config, setup.user, setup.platformConfig);
  if (stored) return stored;
  const followed = setup.authenticates
    ? selectProfileUser(config, { profile: activeProfile }).resolved
    : undefined;
  return followed ?? setup.user;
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
    let profileSetup: ProfileSetup | undefined;
    if (profileName) {
      if (!canSaveProfileName(profileName)) {
        throw CLIError({
          code: "PROFILE_OPTIONS_INVALID",
          message: `Profile name "${profileName}" cannot be saved.`,
          command: "workspace create",
        });
      }
      const config = await readPlatformConfig();
      if (config.profiles[profileName]) {
        throw CLIError({
          code: "PROFILE_EXISTS",
          message: `Profile "${profileName}" already exists.`,
        });
      }

      const activeProfileName = args.profile;
      const {
        requested: profileUser,
        resolved: resolvedProfileUser,
        platformConfig,
      } = selectProfileUser(config, args);
      if (!profileUser) {
        throw CLIError({
          code: "USER_NOT_SET",
          message: "Current user not found.",
          suggestion: "Log in or specify --profile-user to create a profile.",
          command: "workspace create",
        });
      }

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
        authenticates:
          selectProfileUser(config, { profile: activeProfileName }).resolved ===
          resolvedProfileUser,
        platformConfig,
        platformSettings: profilePlatformSettings(platformConfig),
      };
    }

    const workspace = await runWorkspaceCreation(
      cliDeps(args),
      {
        name: args.name,
        region: args.region,
        deleteProtection: args["delete-protection"],
        ...locationIds(args),
        ttl: args.ttl,
        profile: args.profile,
      },
      {
        onUserDefaults: (defaults) => {
          if (!logger.jsonMode) announceUserDefaults(defaults);
        },
        onUserDefaultsFailure: pointAtUserDefaults,
      },
    );

    let profileInfo: ProfileInfo | undefined;
    if (profileSetup) {
      const config = await readPlatformConfig();
      const platformSettings = profileSetup.platformSettings;
      const user = profileUserAfterCreation(config, profileSetup, args.profile);
      config.profiles[profileSetup.name] = {
        user,
        workspace_id: workspace.id,
        ...(args.permission === "read" ? { readonly: true } : {}),
        ...platformSettings,
      };
      writePlatformConfig(config);
      profileInfo = {
        name: profileSetup.name,
        user,
        workspaceId: workspace.id,
        permission: args.permission,
        ...(platformSettings.platform_url ? { platformUrl: platformSettings.platform_url } : {}),
        ...(platformSettings.oauth2_client_id
          ? { oauth2ClientId: platformSettings.oauth2_client_id }
          : {}),
        ...(platformSettings.console_url ? { consoleUrl: platformSettings.console_url } : {}),
      };

      if (!logger.jsonMode) {
        logger.success(`Profile "${profileSetup.name}" created successfully.`);
      }
    }

    const { ttl, warnings, ...workspaceOutput } = workspace;
    if (!logger.jsonMode) {
      logger.success(`Workspace "${workspaceDisplayName(workspace)}" created successfully.`);
      if (ttl?.state === "written") {
        logger.info(`Workspace becomes prunable at ${ttl.expiresAt.toISOString()}.`);
      }
    }

    if (logger.jsonMode) {
      logger.out({
        ...workspaceOutput,
        ...(ttl ? { ttl: ttlOutput(ttl) } : {}),
        ...(profileInfo ? { profile: profileInfo } : {}),
        ...(warnings ? { warnings } : {}),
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
