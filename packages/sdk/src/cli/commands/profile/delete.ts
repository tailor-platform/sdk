import { arg } from "@politty/zod";
import { z } from "zod";
import { defineAppCommand } from "#/cli/args/command";
import { profileNotFoundError } from "#/cli/errors/errors";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";

export const deleteCommand = defineAppCommand({
  name: "delete",
  description: "Delete a profile.",
  args: z.strictObject({
    name: arg(z.string(), {
      positional: true,
      description: "Profile name",
    }),
  }),
  run: async (args) => {
    const config = await readPlatformConfig();

    // Check if profile exists
    if (!config.profiles[args.name]) {
      throw profileNotFoundError(args.name);
    }

    // Delete profile
    delete config.profiles[args.name];
    writePlatformConfig(config);

    logger.success(`Profile "${args.name}" deleted successfully.`);
    printMutationResult({ changed: true, name: args.name });
  },
});
