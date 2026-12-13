import { arg } from "@politty/zod";
import { z } from "zod";
import { recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { resolveProfileName } from "#/cli/args/env-vars";
import { CLIError, profileNotFoundError } from "#/cli/errors/errors";
import {
  readEnvironmentToken,
  readPlatformConfig,
  resolveSelectedUserEntry,
  writePlatformConfig,
} from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { assertDefined } from "#/utils/assert";
import ml from "#/utils/multiline";

const defaultIdSchema = z.union([z.uuid(), z.literal("")]);

export const updateCommand = defineAppCommand({
  name: "update",
  description: "Set the current user's default organization and folder for new workspaces.",
  notes: ml`
    \`workspace create\`, workspace creation during \`deploy\`, and the programmatic \`createWorkspace()\` use the default folder, or directly use the default organization when no folder is set. Every workspace belongs to an organization, so creation fails when neither the command nor these defaults give one. Giving either an organization or a folder replaces both defaults for that run. For the CLI, use --organization-id or --folder-id, or TAILOR_PLATFORM_ORGANIZATION_ID / TAILOR_PLATFORM_FOLDER_ID. The defaults are not used while TAILOR_PLATFORM_TOKEN is set, because that token does not belong to a user logged in here.

    Each run replaces both defaults: --default-organization-id alone clears the default folder, --default-folder-id is accepted only together with --default-organization-id, and --default-organization-id "" clears both. The IDs are not checked against the Platform here; \`workspace create\` and \`deploy\` point back to them when the Platform cannot find them or denies access to them.

    The defaults belong to this user's login on the selected platform, so \`logout\` removes them, and older SDK versions drop them when they rewrite the CLI config file.
  `,
  args: z.strictObject({
    "default-organization-id": arg(defaultIdSchema.optional(), {
      alias: "o",
      description:
        "Organization that `workspace create` uses when no location is given. Pass an empty string to clear the defaults.",
    }),
    "default-folder-id": arg(defaultIdSchema.optional(), {
      alias: "f",
      description:
        "Folder in the default organization that `workspace create` uses (requires --default-organization-id)",
    }),
    profile: workspaceArgs.profile,
  }),
  run: async (args) => {
    const organizationId = args["default-organization-id"];
    const folderId = args["default-folder-id"];
    if (organizationId === undefined && folderId === undefined) {
      throw CLIError({
        code: "USER_UPDATE_EMPTY",
        message: "Please provide at least one property to update.",
        command: "user update",
      });
    }
    if (organizationId === undefined || (organizationId === "" && folderId)) {
      throw CLIError({
        code: "USER_DEFAULT_FOLDER_WITHOUT_ORGANIZATION",
        message: "--default-folder-id requires a --default-organization-id.",
        suggestion: "Pass the organization that owns the folder with --default-organization-id.",
        command: "user update",
      });
    }

    const config = await readPlatformConfig();
    const selected = resolveSelectedUserEntry(config, { profile: args.profile });
    if (!selected) {
      const profileName = resolveProfileName(args.profile);
      throw profileNotFoundError(assertDefined(profileName, "Only a named profile can be missing"));
    }
    const { profile: profileName, user, userEntry: entry } = selected;
    const login = {
      command: "tailor",
      args: ["login", ...recoveryContextArgs({ profile: profileName })],
    };
    if (!user) {
      throw CLIError({
        code: "USER_NOT_SET",
        message: "Current user not set.",
        suggestion: "Log in first to register a user.",
        next: login,
      });
    }
    if (!entry) {
      throw CLIError({
        code: "USER_NOT_FOUND",
        message: `User "${user}" has no login of its own on the selected platform.`,
        suggestion: "Log in on that platform to store the defaults with that login.",
        next: login,
      });
    }

    const previousOrganizationId = entry.default_organization_id ?? null;
    const previousFolderId = entry.default_folder_id ?? null;
    delete entry.default_organization_id;
    delete entry.default_folder_id;
    if (organizationId) {
      entry.default_organization_id = organizationId;
      if (folderId) entry.default_folder_id = folderId;
    }
    writePlatformConfig(config);

    const defaultOrganizationId = entry.default_organization_id ?? null;
    const defaultFolderId = entry.default_folder_id ?? null;
    logger.success(
      defaultOrganizationId
        ? `Default organization for new workspaces set to ${defaultOrganizationId} ${
            defaultFolderId ? `with folder ${defaultFolderId}` : "with no default folder"
          }.`
        : "Default organization and folder for new workspaces cleared.",
    );
    if (defaultOrganizationId && readEnvironmentToken()) {
      logger.warn(
        "`workspace create` does not use these defaults while TAILOR_PLATFORM_TOKEN is set.",
      );
    }
    printMutationResult({
      changed:
        previousOrganizationId !== defaultOrganizationId || previousFolderId !== defaultFolderId,
      user,
      profile: profileName || null,
      defaultOrganizationId,
      defaultFolderId,
    });
  },
});
