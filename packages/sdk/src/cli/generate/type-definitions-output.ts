import * as path from "pathe";
import { logger } from "#/cli/ui/logger";
import type { GenerateUserTypesResult } from "./type-generator";

/**
 * Print what generating the user type definitions did: the file it wrote, or its failure.
 * @param typeDefinitions - What `generateUserTypes()` returned; nothing is printed when undefined
 */
export function printTypeDefinitions(typeDefinitions: GenerateUserTypesResult | undefined): void {
  if (typeDefinitions === undefined) return;
  if (typeDefinitions.written) {
    logger.newline();
    logger.success(
      `Generated type definitions: ${path.relative(process.cwd(), typeDefinitions.path)}`,
      { mode: "plain" },
    );
    return;
  }
  if (typeDefinitions.reason === "failed") {
    logger.error("Error generating types");
    const { message } = typeDefinitions.error;
    logger.error(typeof message === "string" ? message : JSON.stringify(message));
  }
}
