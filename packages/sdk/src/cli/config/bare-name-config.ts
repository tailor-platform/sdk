import { CLIError, isCLIError } from "#/cli/errors/errors";
import { loadConfigFile, type LoadedConfigFile } from "./config-loader";

export interface LoadConfigForBareNameParams {
  /** Path given with `--config`. */
  configPath: string | undefined;
  /** The unqualified name the user passed. */
  value: string;
  /** The qualified form that works without a config file, e.g. `<auth>/<name>`. */
  qualifiedForm: string;
}

/**
 * Load the config file to resolve the namespace of an unqualified name. Without a config file, the
 * error suggests the qualified form, which needs none.
 * @param params - Config path, the name passed, and its qualified form
 * @returns The loaded config file
 */
export async function loadConfigForBareName(
  params: LoadConfigForBareNameParams,
): Promise<LoadedConfigFile> {
  const { configPath, value, qualifiedForm } = params;
  try {
    return await loadConfigFile(configPath);
  } catch (error) {
    if (isCLIError(error) && error.code === "CONFIG_NOT_FOUND") {
      throw CLIError({
        code: "NAMESPACE_REQUIRED",
        message: `"${value}" does not name its namespace, and no config file was found to resolve it.`,
        suggestion: `Pass the name as ${qualifiedForm}, or run the command from the app directory.`,
        context: { name: value },
        cause: error,
      });
    }
    throw error;
  }
}
