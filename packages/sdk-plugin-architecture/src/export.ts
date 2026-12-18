import * as fs from "node:fs";
import {
  analyzeApplication,
  arg,
  configArg,
  defineAppCommand,
  logger,
} from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { z } from "zod";
import { renderViewerHtml } from "./viewer";

export const architectureExportCommand = defineAppCommand({
  name: "export",
  description:
    "Export the application architecture graph as JSON, or as a self-contained HTML viewer.",
  args: z.strictObject({
    ...configArg,
    html: arg(z.boolean().default(false), {
      description: "Output the HTML viewer instead of JSON",
    }),
    output: arg(z.string().optional(), {
      alias: "o",
      description: "Write to this file instead of standard output",
      completion: { type: "file" },
    }),
  }),
  run: async (args) => {
    const graph = await analyzeApplication({ configPath: args.config });
    const content = args.html
      ? renderViewerHtml(graph, undefined, { view: "both" })
      : `${JSON.stringify(graph, null, 2)}\n`;

    if (args.output) {
      const outputPath = path.resolve(process.cwd(), args.output);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, content, "utf8");
      logger.success(`Exported architecture to ${path.relative(process.cwd(), outputPath)}`);
      return;
    }
    logger.out(content);
  },
});
