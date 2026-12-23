import * as path from "pathe";
import { z } from "zod";
import { configArg } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { generate } from "#/cli/commands/generate/service";
import { printTypeDefinitions } from "#/cli/generate/type-definitions-output";
import { logger, styles } from "#/cli/ui/logger";
import type { GenerateProgressEvent } from "./options";

function printGenerateProgress(event: GenerateProgressEvent): void {
  switch (event.type) {
    case "typeDefinitionsGenerated":
      printTypeDefinitions(event.typeDefinitions);
      return;
    case "generationStarted": {
      const target =
        event.application === undefined
          ? `workspace: ${styles.highlight(path.relative(process.cwd(), event.configPath))}`
          : `application: ${styles.highlight(event.application)}`;
      logger.newline();
      logger.log(`Generation for ${target}`);
      return;
    }
    case "pluginFilesWritten":
      logger.log(`${event.plugin} | generation complete`);
      return;
  }
}

export const generateCommand = defineAppCommand({
  name: "generate",
  description: "Generate files using Tailor configuration.",
  args: z.strictObject({
    ...configArg,
  }),
  run: async (args) => {
    const { initTelemetry } = await import("#/cli/telemetry/index");
    await initTelemetry();
    const result = await generate({
      configPath: args.config,
      onProgress: printGenerateProgress,
    });
    if (logger.jsonMode) logger.out(result);
  },
});
