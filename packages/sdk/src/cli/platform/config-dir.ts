import * as os from "node:os";
import * as path from "pathe";
import { readStringEnv } from "#/cli/args/env-vars";

/**
 * Directory holding the CLI's per-user files (stored logins, crash reports, query history):
 * `tailor-platform` under `XDG_CONFIG_HOME`, else under `~/.config`. Read on each call, so a
 * value an env file sets applies. A relative `XDG_CONFIG_HOME` is ignored, as the XDG Base
 * Directory spec requires.
 * @returns The directory, or undefined when neither an absolute `XDG_CONFIG_HOME` nor a home
 *   directory is set
 */
export function platformConfigDir(): string | undefined {
  const xdgConfigHome = readStringEnv("XDG_CONFIG_HOME");
  const base = xdgConfigHome && path.isAbsolute(xdgConfigHome) ? xdgConfigHome : homeConfigDir();
  return base ? path.join(base, "tailor-platform") : undefined;
}

function homeConfigDir(): string | undefined {
  const home = os.homedir();
  return home ? path.join(home, ".config") : undefined;
}

/**
 * Path of the platform config file that stores logins and profiles.
 * @returns The path, or undefined when there is no {@link platformConfigDir}
 */
export function platformConfigFile(): string | undefined {
  const dir = platformConfigDir();
  return dir ? path.join(dir, "config.yaml") : undefined;
}
