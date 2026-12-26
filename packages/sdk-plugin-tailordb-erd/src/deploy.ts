import {
  assertWritable,
  deployLockArgs,
  deployStaticWebsite,
  deploymentArgs,
  defineAppCommand,
  logger,
  arg,
  renderUploadProgress,
  untilInterrupted,
  withCommandDeployLock,
} from "@tailor-platform/sdk/cli";
import { z } from "zod";
import { prepareErdBuilds } from "./export";
import { initErdDeployContext } from "./utils";

function logSkippedFiles(skippedFiles: string[]): void {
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

export const erdDeployCommand = defineAppCommand({
  name: "deploy",
  description: "Deploy ERD static website for TailorDB namespace(s).",
  args: z.strictObject({
    ...deploymentArgs,
    namespace: arg(z.string().optional(), {
      alias: "n",
      description:
        "TailorDB namespace name (optional - deploys all namespaces with an ERD site configured if omitted)",
    }),
    ...deployLockArgs,
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const { client, workspaceId } = await initErdDeployContext(args);
      const buildResults = await prepareErdBuilds({
        configPath: args.config,
        namespace: args.namespace,
        requireErdSite: true,
      });

      const deployResults = await withCommandDeployLock(
        args,
        { workspaceId, operation: "tailordb erd deploy" },
        () =>
          Promise.all(
            buildResults.map(async (result) => {
              if (!logger.jsonMode) {
                logger.info(
                  `Deploying ERD for namespace "${result.namespace}" to site "${result.erdSite}"...`,
                );
              }

              const { url, skippedFiles } = await deployStaticWebsite(
                client,
                workspaceId,
                result.erdSite,
                result.distDir,
                { onProgress: logger.jsonMode ? undefined : renderUploadProgress() },
              );

              return {
                namespace: result.namespace,
                erdSite: result.erdSite,
                url,
                skippedFiles,
              };
            }),
          ),
      );
      logger.newline();

      if (logger.jsonMode) {
        logger.out(deployResults);
      } else {
        for (const result of deployResults) {
          logSkippedFiles(result.skippedFiles);
          logger.newline();
          logger.success(`ERD site "${result.erdSite}" deployed successfully.`);
          logger.out(result.url);
        }
      }
    }),
});
