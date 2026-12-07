import { z } from "zod";
import { recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { loadAuthStatus } from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";

export const statusCommand = defineAppCommand({
  name: "status",
  description: "Show the active Tailor Platform authentication status without printing tokens.",
  args: z.strictObject({
    profile: workspaceArgs.profile,
  }),
  run: async ({ profile }) => {
    const status = await loadAuthStatus({ profile });
    logger.out(status);
    if (!status.authenticated) {
      throw CLIError({
        code: "NOT_AUTHENTICATED",
        message: "Not authenticated.",
        suggestion: "Log in and try again.",
        next: { command: "tailor", args: ["login", ...recoveryContextArgs({ profile })] },
      });
    }
  },
});
