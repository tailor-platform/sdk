import { findUpSync } from "find-up-simple";
import { CONFIG_FILE_NAME } from "#/cli/args/args";
import { readStringEnv } from "#/cli/args/env-vars";

/**
 * Find the nearest `tailor.config.ts` in a directory or its parent directories.
 * @param cwd - Directory to start the search from
 * @returns Path of the config file, or undefined when none is found
 */
export function findConfigFile(cwd: string): string | undefined {
  return findUpSync(CONFIG_FILE_NAME, { cwd });
}

/**
 * Load config path from command options, environment variables, or search parent directories.
 * In CLI context, env fallback is also handled by politty's arg env option.
 * Priority: opts/config > env/config > search parent directories
 * @param configPath - Optional explicit config path
 * @returns Resolved config path or undefined
 */
export function loadConfigPath(configPath?: string): string | undefined {
  if (configPath) {
    return configPath;
  }
  return readStringEnv("TAILOR_CONFIG_PATH") ?? findConfigFile(process.cwd());
}
