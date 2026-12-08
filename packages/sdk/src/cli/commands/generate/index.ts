import { z } from "zod";
import { configArg } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { generate } from "#/cli/commands/generate/service";

export const generateCommand = defineAppCommand({
  name: "generate",
  description: "Generate files using Tailor configuration.",
  args: z.strictObject({
    ...configArg,
  }),
  run: async (args) => {
    const { initTelemetry } = await import("#/cli/telemetry/index");
    await initTelemetry();
    await generate({
      configPath: args.config,
    });
  },
});
