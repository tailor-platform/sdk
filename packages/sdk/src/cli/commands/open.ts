// oxlint-disable-next-line no-restricted-imports -- Needs to know whether the launch failed, which openBrowser does not return.
import open from "open";
import { z } from "zod";
import { appArg, deploymentArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { configApplications, selectApplication } from "#/cli/config/config-applications";
import { loadConfigFile } from "#/cli/config/config-loader";
import { loadConsoleBaseUrl } from "#/cli/platform/context";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";

export const openCommand = defineAppCommand({
  name: "open",
  description: "Open Tailor Platform Console.",
  args: z.strictObject({
    ...deploymentArgs,
    ...appArg("the application list of the workspace"),
  }),
  run: async (args) => {
    const workspaceId = await cliDeps(args).loadWorkspaceId({
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });
    const applicationName = selectApplication(
      configApplications(await loadConfigFile(args.config)),
      args.app,
    )?.name;
    const applicationsPath = `/workspaces/${workspaceId}/services/applications`;
    const consolePath =
      applicationName === undefined
        ? applicationsPath
        : `${applicationsPath}/${encodeURIComponent(applicationName)}`;
    const consoleBaseUrl = await loadConsoleBaseUrl({
      profile: args.profile,
      ...(args["workspace-id"] !== undefined ? { allowMissingProfile: true } : {}),
    });
    const consoleUrl = new URL(consolePath, consoleBaseUrl).toString();
    const jsonOutput = logger.jsonMode;

    logger.info("Opening Tailor Platform Console...");

    let opened = true;
    try {
      await open(consoleUrl);
    } catch {
      opened = false;
    }

    if (jsonOutput) {
      logger.out({
        consoleUrl,
        workspaceId,
        ...(applicationName === undefined ? {} : { applicationName }),
        opened,
      });
      return;
    }

    if (opened) {
      logger.out(`Console URL: ${consoleUrl}`);
      logger.out(`Workspace ID: ${workspaceId}`);
      if (applicationName !== undefined) {
        logger.out(`Application Name: ${applicationName}`);
      }
    } else {
      logger.warn(
        `Failed to open browser automatically. Please open this URL manually:\n${consoleUrl}`,
      );
    }
  },
});
