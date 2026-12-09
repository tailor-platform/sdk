import * as path from "pathe";
import { isCI } from "std-env";
import { readBooleanEnv } from "#/cli/args/env-vars";
import { platformConfigDir } from "#/cli/platform/config-dir";

export interface CrashReportConfig {
  readonly localEnabled: boolean;
  readonly remoteEnabled: boolean;
  readonly localDir: string;
}

/**
 * Parse crash report configuration from environment variables.
 * Local crash log writing follows TAILOR_CRASH_REPORTS_LOCAL and remote sending
 * TAILOR_CRASH_REPORTS_REMOTE, with their defaults in `cliEnvVars`.
 * Both are auto-disabled in CI environments.
 * @returns Crash report configuration
 */
export function parseCrashReportConfig(): CrashReportConfig {
  if (isCI) {
    return {
      localEnabled: false,
      remoteEnabled: false,
      localDir: "",
    };
  }

  const localEnabled = readBooleanEnv("TAILOR_CRASH_REPORTS_LOCAL");
  const remoteEnabled = readBooleanEnv("TAILOR_CRASH_REPORTS_REMOTE");
  const configDir = platformConfigDir();
  const localDir = configDir ? path.join(configDir, "crash-reports") : "";

  return {
    localEnabled: localEnabled && localDir !== "",
    remoteEnabled,
    localDir,
  };
}
