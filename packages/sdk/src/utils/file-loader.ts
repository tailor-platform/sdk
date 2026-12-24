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
  return filePath.replace(/[*?[{}()]/g, (char) => `[${char}]`);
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

  // The config directory alone decides the form, also for the fallback: with `cwd`, `**` can enter
  // symlinked directories on Node 22 and 24.
  const asPattern =
    literalFilePattern(baseDir) === baseDir ? (dir: string) => dir : literalFilePattern;
  const resolved = resolveFiles(config, baseDir, asPattern(baseDir), report);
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
  const cwd = process.cwd();
  return { files: resolveFiles(config, cwd, asPattern(cwd), report).files, baseDir: cwd };
}

interface ResolvedFiles {
  files: string[];
  /** Whether any non-`!` `files` pattern matched anything under baseDir, before any exclusion. */
  matchedAnyPattern: boolean;
}

function resolveFiles(
  config: FileLoadConfig,
  baseDir: string,
  baseDirPattern: string,
  report: FileLoadWarningReporter,
): ResolvedFiles {
  const resolvedIgnorePatterns = (config.ignores ?? []).map((ignorePattern) =>
    path.resolve(baseDirPattern, ignorePattern),
  );

  const rules = config.files.map((pattern) => parseFilePattern(pattern, baseDirPattern));
  // Map insertion order keeps each file at the position its first match produced.
  const lastPositiveRuleIndex = new Map<string, number>();
  let matchedAnyPattern = false;
  rules.forEach((rule, ruleIndex) => {
    if (rule.negated) return;
    try {
      const matchedFiles =
        baseDirPattern === baseDir
          ? fs.globSync(rule.absolutePattern)
          : globFrom(baseDir, path.relative(baseDirPattern, rule.absolutePattern));
      if (matchedFiles.length > 0) {
        matchedAnyPattern = true;
      }
      const skipsTestFiles = config.ignores === undefined && !hasTestFileSuffix(rule.pattern);
      for (const file of matchedFiles) {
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
        !rules
          .slice(ruleIndex + 1)
          .some((rule) => rule.negated && path.matchesGlob(file, rule.absolutePattern)),
    )
    .map(([file]) => file)
    .filter(
      (file) =>
        !resolvedIgnorePatterns.some((ignorePattern) => path.matchesGlob(file, ignorePattern)),
    );

  return { files, matchedAnyPattern };
}

function globFrom(baseDir: string, relativePattern: string): string[] {
  // `fs.globSync` finds nothing for its `cwd` itself or the directory right above it.
  if (relativePattern === "" || relativePattern === "..") {
    return [path.resolve(baseDir, relativePattern)];
  }
  return fs.globSync(relativePattern, { cwd: baseDir }).map((file) => path.resolve(baseDir, file));
}

interface FilePatternRule {
  /** The `files` entry as written. */
  pattern: string;
  /** Whether the entry starts with `!` and excludes the files it matches. */
  negated: boolean;
  /** The entry without its `!`, resolved against the base directory's pattern. */
  absolutePattern: string;
}

function parseFilePattern(pattern: string, baseDirPattern: string): FilePatternRule {
  const negated = pattern.startsWith("!");
  const glob = negated ? pattern.slice(1) : pattern;
  return { pattern, negated, absolutePattern: path.resolve(baseDirPattern, glob) };
}

function hasTestFileSuffix(patternOrFile: string): boolean {
  return TEST_FILE_SUFFIXES.some((suffix) => patternOrFile.endsWith(suffix));
}
