import { randomUUID } from "node:crypto";
// eslint-disable-next-line no-restricted-imports -- test fixture script, node:path is fine here
import * as path from "node:path";
import { deploy } from "#/cli/commands/deploy/deploy";
import { generate } from "#/cli/commands/generate/service";
import type { BundledScripts } from "#/cli/commands/deploy/function-registry";

const fixtureDir = path.dirname(new URL(import.meta.url).pathname);

/**
 * Generates and builds test fixture output (plugins + bundles).
 * @param outputDir - Empty directory to write the generated files to
 * @returns The in-memory bundled scripts.
 */
export async function prepareFixtures(outputDir: string): Promise<BundledScripts> {
  process.env.TAILOR_PLATFORM_WORKSPACE_ID ??= randomUUID();

  const configPath = path.join(fixtureDir, "tailor.config.ts");

  process.env.TAILOR_BUILD_OUTPUT_DIR = outputDir;

  // Generate plugin output (db.ts, enums.ts)
  await generate({ configPath });

  // Build resolver/executor/workflow bundles (in-memory)
  const result = await deploy({ configPath, buildOnly: true });
  return result!.bundledScripts;
}
