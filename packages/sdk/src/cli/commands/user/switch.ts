import { arg } from "@politty/zod";
import { z } from "zod";
import { recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import {
  readPlatformConfig,
  requireSelectedProfile,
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
    const {
      profile,
      profileEntry,
      user: previousUser,
      platformConfig,
    } = requireSelectedProfile(config, args.profile);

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
          args: ["login", ...recoveryContextArgs({ profile })],
        },
      });
    }

    if (profileEntry) {
      profileEntry.user = user;
    } else {
      config.current_user = user;
    }
    writePlatformConfig(config);

    logger.success(`Current user set to "${user}" successfully.`);
    printMutationResult({
      changed: previousUser !== user,
      user,
      profile: profile || null,
    });
  },
});
