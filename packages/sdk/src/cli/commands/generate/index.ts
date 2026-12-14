import { z } from "zod";
import { configArg } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { generate } from "#/cli/commands/generate/service";
import { logger } from "#/cli/ui/logger";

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
    });
    if (logger.jsonMode) logger.out(result);
  },
});
