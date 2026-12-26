import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import { deployLockArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { loadAccessToken, loadWorkspaceId } from "#/cli/platform/context";
import { untilInterrupted, withCommandDeployLock } from "#/cli/platform/deploy-lock-command";
import { cliDeps } from "#/cli/platform/deps";
import {
  deployStaticWebsite,
  renderUploadProgress,
  staticWebsiteDeployTimeoutError,
} from "#/cli/staticwebsite/deploy";
import { logger } from "#/cli/ui/logger";
import { withTimeout } from "#/cli/ui/progress";

/**
 * Log skipped files after a deployment, including reasons for skipping.
 * @param skippedFiles - List of skipped file descriptions
 */
function logSkippedFiles(skippedFiles: string[]) {
  if (skippedFiles.length === 0) {
    return;
  }
  logger.warn(
    "Deployment completed, but some files failed to upload. These files may have unsupported content types or other validation issues. Please review the list below:",
  );
  for (const file of skippedFiles) {
    logger.log(`  - ${file}`);
  }
}

export const deployCommand = defineAppCommand({
  name: "deploy",
  description: "Deploy a static website from a local build directory.",
  args: z.strictObject({
    ...workspaceArgs,
    ...deployLockArgs,
    name: arg(z.string(), {
      alias: "n",
      description: "Static website name",
    }),
    dir: arg(z.string(), {
      alias: "d",
      description: "Path to the static website files",
      completion: { type: "directory" },
    }),
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const deps = cliDeps(args);
      const accessToken = await loadAccessToken({
        profile: args.profile,
      });
      const client = await deps.initOperatorClient(accessToken);

      const name = args.name;
      const dir = path.resolve(process.cwd(), args.dir);
      const workspaceId = await loadWorkspaceId({
        workspaceId: args["workspace-id"],
        profile: args.profile,
      });

      const { url, skippedFiles, warnings } = await withCommandDeployLock(
        args,
        { workspaceId, operation: "staticwebsite deploy" },
        () => {
          logger.info(`Deploying static website "${name}" from directory: ${args.dir}`);
          return withTimeout(
            deployStaticWebsite(client, workspaceId, name, dir, {
              onProgress: logger.jsonMode ? undefined : renderUploadProgress(),
            }),
            // 10 minutes
            10 * 60_000,
            staticWebsiteDeployTimeoutError,
          );
        },
      );

      if (logger.jsonMode) {
        logger.out({ name, workspaceId, url, skippedFiles, warnings });
      } else {
        logger.success(`Static website "${name}" deployed successfully. URL: ${url}`);
        logSkippedFiles(skippedFiles);
      }
    }),
});
