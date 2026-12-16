import { userAgentFromVersion } from "#/cli/platform/user-agent";
import { readPackageJson } from "#/cli/process/package-json";
import { logger } from "#/cli/ui/logger";
import { parseCrashReportConfig } from "./config";
import { buildCrashReport, type ErrorType } from "./report";
import { sendCrashReport } from "./sender";
import { writeCrashReport } from "./writer";

/**
 * Report an unexpected crash. Writes a local crash log file and optionally
 * sends the report to a remote endpoint. Displays a user-facing message
 * with the crash log path and a command to submit the report.
 *
 * Never throws - all errors are silently caught.
 * @param error - The error that caused the crash
 * @param errorType - How the error was caught
 */
export async function reportCrash(error: unknown, errorType: ErrorType): Promise<void> {
  try {
    const config = parseCrashReportConfig();
    if (!config.localEnabled && !config.remoteEnabled) return;

    const packageJson = await readPackageJson();
    const sdkVersion = packageJson.version ?? "unknown";

    const report = buildCrashReport({ error, sdkVersion, errorType });

    if (config.localEnabled) {
      const filePath = writeCrashReport(report, config.localDir);
      if (filePath) {
        logger.log(
          [
            "",
            "An unexpected error occurred. A crash report has been saved to:",
            `  ${filePath}`,
            "",
            "To submit this report:",
            `  tailor crashreport send --file "${filePath}"`,
          ].join("\n"),
        );
      }
    }

    if (config.remoteEnabled) {
      const ua = userAgentFromVersion(sdkVersion);
      await sendCrashReport(report, ua);
    }
  } catch {
    // Never throw from crash reporting
  }
}

let installed = false;

/**
 * Report an error the CLI handles but did not expect, once {@link initCrashReporting} has
 * installed crash reporting; a programmatic call writes and sends nothing.
 *
 * Never throws.
 * @param error - The error
 */
export async function reportHandledCrash(error: unknown): Promise<void> {
  if (installed) await reportCrash(error, "handledError");
}

/**
 * Register global uncaughtException and unhandledRejection handlers.
 * These catch errors outside the normal cleanup flow (e.g., during
 * argument parsing). Should be called once at CLI startup before runMain.
 */
export function initCrashReporting(): void {
  const config = parseCrashReportConfig();
  if (!config.localEnabled && !config.remoteEnabled) return;
  installed = true;

  const handleFatal = (error: unknown, errorType: ErrorType) => {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(message);
    void reportCrash(error, errorType).finally(() => {
      process.exit(1);
    });
  };

  process.on("uncaughtException", (error) => handleFatal(error, "uncaughtException"));
  process.on("unhandledRejection", (reason) => handleFatal(reason, "unhandledRejection"));
}
