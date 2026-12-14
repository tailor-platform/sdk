import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { loadAccessToken } from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";

export const tokenCommand = defineAppCommand({
  name: "token",
  description:
    "Print a valid Tailor Platform access token to stdout, refreshing it first if it expires within five minutes.",
  args: z.strictObject({
    profile: workspaceArgs.profile,
  }),
  run: async ({ profile }) => {
    const token = await loadAccessToken({ profile });
    logger.out(token);
  },
});
