import { arg } from "@politty/zod";
import { z } from "zod";
import { recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { resolveProfileName } from "#/cli/args/env-vars";
import { CLIError, profileNotFoundError } from "#/cli/errors/errors";
import {
  platformConfigFromProfile,
  readPlatformConfig,
  resolveConfigUser,
  writePlatformConfig,
} from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";

export const switchCommand = defineAppCommand({
  name: "switch",
  description: "Set current user.",
  args: z.strictObject({
    user: arg(z.string(), {
      positional: true,
      description: "User email address or machine user client ID",
    }),
    profile: workspaceArgs.profile,
  }),
  run: async (args) => {
    const config = await readPlatformConfig();
    const activeProfileName = resolveProfileName(args.profile);
    const activeProfileEntry = activeProfileName ? config.profiles[activeProfileName] : undefined;
    if (activeProfileName && !activeProfileEntry) {
      throw profileNotFoundError(activeProfileName);
    }
    const platformConfig = activeProfileEntry
      ? platformConfigFromProfile(activeProfileEntry)
      : undefined;

    if (args.user.includes("|")) {
      throw CLIError({
        code: "USER_NAME_INVALID",
        message: `User "${args.user}" looks like a platform-scoped token key. Pass the user name without the platform URL and select the platform with TAILOR_PLATFORM_URL or a profile.`,
        command: "user switch",
      });
    }

    const user = resolveConfigUser(config, args.user, platformConfig);
    if (!user) {
      throw CLIError({
        code: "USER_NOT_FOUND",
        message: `User "${args.user}" not found.`,
        suggestion: "Log in first to register this user.",
        next: {
          command: "tailor",
          args: ["login", ...recoveryContextArgs({ profile: activeProfileName })],
        },
      });
    }

    const previousUser = activeProfileEntry ? activeProfileEntry.user : config.current_user;
    if (activeProfileEntry) {
      activeProfileEntry.user = user;
    } else {
      config.current_user = user;
    }
    writePlatformConfig(config);

    logger.success(`Current user set to "${user}" successfully.`);
    printMutationResult({
      changed: previousUser !== user,
      user,
      profile: activeProfileName || null,
    });
  },
});
