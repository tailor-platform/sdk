import * as path from "node:path";

/**
 * The directory of the project a plugin runs in: the one holding the config file the CLI found,
 * which is above the working directory when the command runs from a subdirectory.
 * @param env - Environment the CLI started the plugin with
 * @param cwd - Working directory, used when the CLI passed no config file
 * @returns The project directory
 */
export function projectDirectory(env: NodeJS.ProcessEnv, cwd: string): string {
  return env.TAILOR_CONFIG_PATH ? path.resolve(cwd, path.dirname(env.TAILOR_CONFIG_PATH)) : cwd;
}
