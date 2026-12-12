import { logger, type GenerateUserTypesResult } from "@tailor-platform/sdk/cli";
import * as path from "pathe";

/**
 * Print what generating the user type definitions while loading the config did, as `tailor generate` does.
 * @param typeDefinitions - What loading the TailorDB namespaces reported; nothing is printed when undefined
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
