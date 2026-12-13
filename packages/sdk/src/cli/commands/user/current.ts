import { z } from "zod";
import { recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { resolveProfileName } from "#/cli/args/env-vars";
import { CLIError, profileNotFoundError } from "#/cli/errors/errors";
import {
  hasUserTokenEntry,
  platformConfigFromProfile,
  readPlatformConfig,
} from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";

export const currentCommand = defineAppCommand({
  name: "current",
  description: "Show current user.",
  args: z.strictObject({ profile: workspaceArgs.profile }),
  run: async (args) => {
    const config = await readPlatformConfig();
    const profile = resolveProfileName(args.profile);
    const profileEntry = profile ? config.profiles[profile] : undefined;
    if (profile && !profileEntry) {
      throw profileNotFoundError(profile);
    }
    const platformConfig = profileEntry ? platformConfigFromProfile(profileEntry) : undefined;
    const currentUser = profile ? (profileEntry?.user ?? null) : config.current_user;

    // Check if current user is set
    if (!currentUser) {
      throw CLIError({
        code: "USER_NOT_SET",
        message: "Current user not set.",
        suggestion: "Log in first to register a user.",
        next: { command: "tailor", args: ["login", ...recoveryContextArgs({ profile })] },
      });
    }

    // Check if user exists
    if (!hasUserTokenEntry(config, currentUser, platformConfig)) {
      throw CLIError({
        code: "USER_NOT_FOUND",
        message: `Current user '${currentUser}' not found in registered users.`,
        suggestion: "Log in again to register the user.",
        next: { command: "tailor", args: ["login", ...recoveryContextArgs({ profile })] },
      });
    }

    logger.out({ user: currentUser }, { text: (data) => data.user });
  },
});
