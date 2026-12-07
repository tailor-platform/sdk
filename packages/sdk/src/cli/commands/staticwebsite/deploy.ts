import * as fs from "fs";
import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import { workspaceArgs } from "#/cli/shared/args";
import { initOperatorClient } from "#/cli/shared/client";
import { defineAppCommand } from "#/cli/shared/command";
import { loadAccessToken, loadWorkspaceId } from "#/cli/shared/context";
import { CLIError } from "#/cli/shared/errors";
import { logger } from "#/cli/shared/logger";
import { withTimeout } from "#/cli/shared/progress";
import { assertWritable } from "#/cli/shared/readonly-guard";
import { deployStaticWebsite, staticWebsiteDeployTimeoutError } from "#/cli/staticwebsite/deploy";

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
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    logger.info(`Deploying static website "${args.name}" from directory: ${args.dir}`);
    const accessToken = await loadAccessToken({
      profile: args.profile,
    });
    const client = await initOperatorClient(accessToken);

    const name = args.name;
    const dir = path.resolve(process.cwd(), args.dir);
    const workspaceId = await loadWorkspaceId({
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw CLIError({
        code: "DIRECTORY_NOT_FOUND",
        message: `Directory not found or not a directory: ${dir}`,
      });
    }

    const { url, skippedFiles } = await withTimeout(
      deployStaticWebsite(client, workspaceId, name, dir, !args.json),
      // 10 minutes
      10 * 60_000,
      staticWebsiteDeployTimeoutError,
    );

    if (args.json) {
      logger.out({ name, workspaceId, url, skippedFiles });
    } else {
      logger.success(`Static website "${name}" deployed successfully. URL: ${url}`);
      logSkippedFiles(skippedFiles);
    }
  },
});
