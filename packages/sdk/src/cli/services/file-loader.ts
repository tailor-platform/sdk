import { reportWarning } from "#/cli/errors/warnings";
import {
  loadFilesWithBaseDir as loadFilesFrom,
  type FileLoadConfig,
  type FileLoadWarning,
  type LoadedFiles,
} from "#/utils/file-loader";

export type { FileLoadConfig } from "#/utils/file-loader";

/**
 * Load files using the configured patterns and report warnings through `reportWarning`.
 * @param config - Configuration with files patterns and optional ignores patterns
 * @param baseDir - Directory relative patterns are resolved against
 * @returns Array of absolute file paths
 */
export function loadFilesWithIgnores(config: FileLoadConfig, baseDir: string): string[] {
  return loadFilesWithBaseDir(config, baseDir).files;
}

/**
 * Load files like `loadFilesWithIgnores`, also returning the directory the patterns were resolved against.
 * @param config - Configuration with files patterns and optional ignores patterns
 * @param baseDir - Directory relative patterns are resolved against
 * @returns The absolute file paths and the directory their patterns were resolved against
 */
export function loadFilesWithBaseDir(config: FileLoadConfig, baseDir: string): LoadedFiles {
  return loadFilesFrom(config, baseDir, reportFileLoadWarning);
}

function reportFileLoadWarning(warning: FileLoadWarning): void {
  switch (warning.kind) {
    case "cwdFallback": {
      const { message, baseDir, patterns } = warning;
      reportWarning(
        { type: "filePatternsCwdFallback", message, context: { baseDir, patterns } },
        { onceKey: `filePatternsCwdFallback:${baseDir}\0${patterns.join("\0")}` },
      );
      return;
    }
    case "globFailed": {
      const { message, pattern, baseDir, error } = warning;
      reportWarning({
        type: "filePatternGlobFailed",
        message,
        context: { pattern, baseDir, error },
      });
      return;
    }
  }
}
