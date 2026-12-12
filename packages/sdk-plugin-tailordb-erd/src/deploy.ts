import {
  assertWritable,
  deployStaticWebsite,
  deploymentArgs,
  defineAppCommand,
  logger,
  arg,
  type StaticWebsiteDeployProgressEvent,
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

function drawUploadProgress(): (event: StaticWebsiteDeployProgressEvent) => void {
  let total = 0;
  let processed = 0;
  return (event) => {
    switch (event.type) {
      case "uploadStarted":
        total = event.total;
        return;
      case "fileProcessed": {
        processed += 1;
        const percent = Math.round((processed / total) * 100);
        process.stderr.write(`\rUploading files ${processed}/${total} (${percent}%)`);
        return;
      }
      case "uploadFinished":
        process.stderr.write("\n");
        return;
    }
  };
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
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await initErdDeployContext(args);
    const buildResults = await prepareErdBuilds({
      configPath: args.config,
      namespace: args.namespace,
      requireErdSite: true,
    });

    const deployResults = await Promise.all(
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
          { onProgress: logger.jsonMode ? undefined : drawUploadProgress() },
        );

        return {
          namespace: result.namespace,
          erdSite: result.erdSite,
          url,
          skippedFiles,
        };
      }),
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
  },
});
