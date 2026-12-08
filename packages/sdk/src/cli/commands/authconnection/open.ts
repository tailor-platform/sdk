// oxlint-disable-next-line no-restricted-imports -- Needs to know whether the launch failed, which openBrowser does not return.
import open from "open";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { loadConsoleBaseUrl } from "#/cli/platform/context";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";

export const openAuthConnectionCommand = defineAppCommand({
  name: "open",
  description: "Open the auth connections page in the Tailor Platform Console.",
  args: z.strictObject({ ...workspaceArgs }),
  run: async (args) => {
    const workspaceId = await cliDeps(args).loadWorkspaceId({
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });
    const consolePath = `/workspaces/${workspaceId}/services/auth-connections`;
    const consoleBaseUrl = await loadConsoleBaseUrl({
      profile: args.profile,
      ...(args["workspace-id"] !== undefined ? { allowMissingProfile: true } : {}),
    });
    const consoleUrl = new URL(consolePath, consoleBaseUrl).toString();
    const jsonOutput = logger.jsonMode;

    logger.info("Opening auth connections page in Tailor Platform Console...");

    let opened = true;
    try {
      await open(consoleUrl);
    } catch {
      opened = false;
    }

    if (jsonOutput) {
      logger.out({ consoleUrl, workspaceId, opened });
      return;
    }

    if (opened) {
      logger.out(`Console URL: ${consoleUrl}`);
      logger.out(`Workspace ID: ${workspaceId}`);
    } else {
      logger.warn(
        `Failed to open browser automatically. Please open this URL manually:\n${consoleUrl}`,
      );
    }
  },
});
