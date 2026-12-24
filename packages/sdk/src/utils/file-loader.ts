import * as fs from "node:fs";
import * as path from "pathe";

export interface FileLoadConfig {
  files: string[];
  ignores?: string[] | undefined;
}

const TEST_FILE_SUFFIXES = [".test.ts", ".spec.ts"];

/** A warning about loading files: its text, and what it is about. */
export type FileLoadWarning =
  | {
      /** The patterns matched nothing under baseDir, so they were resolved against process.cwd(). */
      kind: "cwdFallback";
      message: string;
      baseDir: string;
      patterns: string[];
    }
  | {
      kind: "globFailed";
      message: string;
      /** The `files` entry as written. */
      pattern: string;
      /** Directory the pattern was resolved against. */
      baseDir: string;
      error: string;
    };

/** Receives each warning about loading files. */
export type FileLoadWarningReporter = (warning: FileLoadWarning) => void;

// Deduplicate compatibility warnings per destination, directory, and pattern set.
const warnedFallbacks = new WeakMap<(message: string) => void, Set<string>>();

/**
 * Load files matching the given patterns, excluding files that match ignore patterns.
 * A `files` entry starting with `!` excludes the files it matches; for each file, the last
 * `files` entry that matches it decides. Each file is returned once.
 * Unless ignores is specified, test files (*.test.ts, *.spec.ts) are excluded by default:
 * a `files` entry that does not end in `.test.ts` or `.spec.ts` matches no test files.
 * @param config - Configuration with files patterns and optional ignores patterns
 * @param baseDir - Directory relative patterns are resolved against
 * @param warn - Prints glob errors and compatibility warnings, each compatibility warning once
 * @returns Array of absolute file paths
 */
export function loadFilesWithIgnores(
  config: FileLoadConfig,
  baseDir: string,
  warn: (message: string) => void,
): string[] {
  return loadFilesWithBaseDir(config, baseDir, printOnce(warn)).files;
}

function printOnce(warn: (message: string) => void): FileLoadWarningReporter {
  return (warning) => {
    if (warning.kind === "cwdFallback") {
      let warned = warnedFallbacks.get(warn);
      if (!warned) {
        warned = new Set<string>();
        warnedFallbacks.set(warn, warned);
      }
      const fallbackKey = `${warning.baseDir}\0${warning.patterns.join("\0")}`;
      if (warned.has(fallbackKey)) return;
      warned.add(fallbackKey);
    }
    warn(warning.message);
  };
}

/**
 * Write a file path as a `files` pattern that matches that path. Each character a pattern reads
 * as syntax is put in a bracket, which matches it as it is; a backslash does not work here, since
 * pathe turns it into a slash. A path with a comma inside braces matches only in `matchesGlob`:
 * `fs.globSync` expands the braces even in brackets and looks for the alternatives instead.
 * @param filePath - File path, absolute or relative to the pattern's base directory
 * @returns The pattern
 */
export function literalFilePattern(filePath: string): string {
  return filePath.replace(/[*?[{}()]/g, (char) => `[${char}]`).replace(/^!/, "./!");
}

export interface LoadedFiles {
  files: string[];
  /** Directory the patterns were resolved against: baseDir, or process.cwd() after the v1 fallback */
  baseDir: string;
}

/**
 * Load files like `loadFilesWithIgnores`, also returning the directory the patterns were resolved against.
 * @param config - Configuration with files patterns and optional ignores patterns
 * @param baseDir - Directory relative patterns are resolved against
 * @param report - Receives glob errors and compatibility warnings, each time they occur
 * @returns The absolute file paths and the directory their patterns were resolved against
 */
export function loadFilesWithBaseDir(
  config: FileLoadConfig,
  baseDir: string,
  report: FileLoadWarningReporter,
): LoadedFiles {
  if (config.files.length === 0) {
    return { files: [], baseDir };
  }

  const resolved = resolveFiles(config, baseDir, report);
  const allPositivePatternsAbsolute = config.files
    .filter((pattern) => !pattern.startsWith("!"))
    .every((pattern) => path.isAbsolute(pattern));
  if (resolved.matchedAnyPattern || baseDir === process.cwd() || allPositivePatternsAbsolute) {
    return { files: resolved.files, baseDir };
  }

  // v1 compatibility fallback: pre-existing configs may have relative
  // patterns written against the invocation cwd rather than baseDir. Only
  // triggers when baseDir's patterns matched nothing at all (not merely
  // "matched, but every hit got filtered out by ignores") — otherwise this
  // fallback would reintroduce the same cross-app file bleed this baseDir
  // resolution is meant to prevent. Also skipped when every non-`!` pattern
  // is already absolute, since baseDir can't change an absolute pattern's
  // resolution — re-running against cwd would just repeat the same glob.
  report({
    kind: "cwdFallback",
    message:
      `No files matched "${config.files.join(", ")}" relative to "${baseDir}"; falling back to ` +
      `process.cwd(). Update this config's file patterns to be relative to its own directory; ` +
      `this fallback will be removed in v3.`,
    baseDir,
    patterns: config.files,
  });
  return { files: resolveFiles(config, process.cwd(), report).files, baseDir: process.cwd() };
}

interface ResolvedFiles {
  files: string[];
  /** Whether any non-`!` `files` pattern matched anything under baseDir, before any exclusion. */
  matchedAnyPattern: boolean;
}

function resolveFiles(
  config: FileLoadConfig,
  baseDir: string,
  report: FileLoadWarningReporter,
): ResolvedFiles {
  const literalBaseDir = literalFilePattern(baseDir);
  const matches = (file: string, glob: string) =>
    path.matchesGlob(file, path.resolve(literalBaseDir, glob));

  const rules = config.files.map((pattern) => parseFilePattern(pattern));
  // Map insertion order keeps each file at the position its first match produced.
  const lastPositiveRuleIndex = new Map<string, number>();
  let matchedAnyPattern = false;
  rules.forEach((rule, ruleIndex) => {
    if (rule.negated) return;
    try {
      // On Node 22 and 24, `**` after a leading `./` enters symlinked directories.
      const matchedFiles = fs.globSync(path.normalize(rule.glob), { cwd: baseDir });
      if (matchedFiles.length > 0) {
        matchedAnyPattern = true;
      }
      const skipsTestFiles = config.ignores === undefined && !hasTestFileSuffix(rule.pattern);
      for (const matchedFile of matchedFiles) {
        const file = path.resolve(baseDir, matchedFile);
        if (skipsTestFiles && hasTestFileSuffix(file)) continue;
        lastPositiveRuleIndex.set(file, ruleIndex);
      }
    } catch (error) {
      // A glob failure means we don't know whether baseDir has matching
      // files, not that it has none — treat it as a match so it can't
      // trigger the v1 compatibility fallback below.
      matchedAnyPattern = true;
      report({
        kind: "globFailed",
        message: `Failed to glob pattern "${rule.pattern}": ${String(error)}`,
        pattern: rule.pattern,
        baseDir,
        error: String(error),
      });
    }
  });

  const files = [...lastPositiveRuleIndex]
    .filter(
      ([file, ruleIndex]) =>
        !rules.slice(ruleIndex + 1).some((rule) => rule.negated && matches(file, rule.glob)),
    )
    .map(([file]) => file)
    .filter(
      (file) => !(config.ignores ?? []).some((ignorePattern) => matches(file, ignorePattern)),
    );

  return { files, matchedAnyPattern };
}

interface FilePatternRule {
  /** The `files` entry as written. */
  pattern: string;
  /** Whether the entry starts with `!` and excludes the files it matches. */
  negated: boolean;
  /** The entry without its `!`. */
  glob: string;
}

function parseFilePattern(pattern: string): FilePatternRule {
  const negated = pattern.startsWith("!");
  return { pattern, negated, glob: negated ? pattern.slice(1) : pattern };
}

function hasTestFileSuffix(patternOrFile: string): boolean {
  return TEST_FILE_SUFFIXES.some((suffix) => patternOrFile.endsWith(suffix));
}
