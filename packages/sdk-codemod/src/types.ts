import type { RunnerMetadata } from "./runner-metadata";

/** A before/after code pair shown in the generated migration doc. */
interface CodemodExample {
  /** Code as written before the migration. */
  before: string;
  /** Code after the migration. */
  after: string;
  /** Optional one-line caption explaining the example. */
  caption?: string;
  /** Fenced-code-block language for the example (default: "ts"). */
  lang?: string;
}

export type CodemodPattern = string | RegExp;

export type CodemodPatternGroup = CodemodPattern | CodemodPattern[];

/**
 * Metadata for a codemod package.
 */
export interface CodemodPackage {
  /** Unique identifier (e.g., "v2/define-generators-to-plugins") */
  id: string;
  /** Human-readable display name */
  name: string;
  /** Description of what this codemod transforms */
  description: string;
  /** Minimum source version this codemod applies from (semver, inclusive) */
  since: string;
  /** Target version this codemod upgrades to (semver, exclusive upper bound) */
  until: string;
  /** Earliest prerelease target that should apply this codemod before `until` is stable. */
  prereleaseUntil?: string;
  /**
   * Path to the transform script relative to the codemods root. Omit for a
   * codemod-less ("manual") migration that ships only guidance — `prompt`,
   * `examples`, and/or `suspiciousPatterns` — with no automatic transform.
   */
  scriptPath?: string;
  /** The script only reports findings and rewrites nothing, so the migration is manual. */
  reviewOnly?: boolean;
  /** Custom file glob patterns. Defaults to TypeScript patterns when omitted. */
  filePatterns?: string[];
  /**
   * Patterns to detect in post-transform file content for manual migration
   * warnings. A plain string warns when that substring is present, a `RegExp`
   * warns when it matches, and an array group warns only when every member is
   * present (AND), letting a rule target a co-occurrence such as
   * `executeScript` used together with `JSON.stringify`. In source files,
   * comments and string literals are masked before matching, and identifier-like
   * string patterns must match token boundaries.
   */
  legacyPatterns?: CodemodPatternGroup[];
  /**
   * Patterns to detect only inside string/template fragments of source files
   * after a transform runs. Use this when a migration normally masks source
   * strings for residual matching, but selected string content still needs a
   * manual follow-up warning.
   */
  sourceStringLegacyPatterns?: CodemodPatternGroup[];
  /**
   * Patterns to detect only inside comments and JSX text of source files after
   * a transform runs. Use this for source text that is intentionally masked
   * from generic residual matching, but still contains user-facing command
   * examples that need a manual follow-up warning.
   */
  sourceTextLegacyPatterns?: CodemodPatternGroup[];
  /**
   * Patterns that, when present in a file's content as of this codemod's
   * position in the transform chain (after its own and earlier codemods'
   * transforms, before later codemods'), mark it as a candidate for
   * LLM-assisted review. Use this for migrations the
   * deterministic transform cannot safely complete on its own (e.g. a value
   * reached through a variable or a dynamic expression). An array group
   * matches only when every pattern in the group is present (AND). Unlike
   * `legacyPatterns`, these do not need to be exhaustive: a broad signal such
   * as the API name is enough to point an LLM at the right files. Source files
   * use the same comment/string and token-boundary matching as
   * `legacyPatterns`. Has no effect unless `prompt` is also set.
   */
  suspiciousPatterns?: CodemodPatternGroup[];
  /**
   * Patterns to detect only inside string/template fragments of source files
   * for LLM-assisted review. Use this when source strings normally remain
   * masked for `suspiciousPatterns`, but embedded code snippets may still need
   * manual migration. Has no effect unless `prompt` is also set.
   */
  sourceStringSuspiciousPatterns?: CodemodPatternGroup[];
  /**
   * Patterns to detect inside the string values of `.json` files for
   * LLM-assisted review. Each value is decoded and matched on its own, so a
   * match cannot cross from one value into the next in a single-line file,
   * and every pattern of an array group must match inside the same value.
   * For a `.json` file that parses, `suspiciousPatterns` are not matched
   * against its raw text; a file that does not parse falls back to them.
   * Has no effect unless `prompt` is also set.
   */
  jsonStringSuspiciousPatterns?: CodemodPatternGroup[];
  /**
   * Prompt that instructs an LLM how to finish the migration for files matched
   * by `suspiciousPatterns`, `sourceStringSuspiciousPatterns`, or
   * `jsonStringSuspiciousPatterns`.
   */
  prompt?: string;
  /** Codemod ids whose LLM review prompt supersedes this prompt when both are selected. */
  reviewSupersededBy?: string[];
  /** Before/after examples shown in the generated migration doc. */
  examples?: CodemodExample[];
  /**
   * Marks an informational behavioral change (a runtime/CLI change with no
   * source to migrate), not a migration. Rendered in a separate "Behavioral
   * changes" section, never on the automation-level axis.
   */
  notice?: boolean;
}

/** A specific location that needs manual or LLM-assisted migration review. */
export interface LlmReviewFinding {
  /** File path relative to the transformed project root. */
  file: string;
  /**
   * One-based line number in the final post-transform file content.
   * Detector-reported lines are remapped through the rewrites made after the
   * content the detector received.
   */
  line: number;
  /** Short reason this location needs review. */
  message: string;
  /**
   * Trimmed source line or nearby expression for local context, as the
   * detector saw it — possibly before the rewrites made after the content it
   * received.
   */
  excerpt: string;
}

/**
 * Detector exported by a transform module for precise review locations.
 * Exported as `reviewFindings`, it receives the file content as of the
 * codemod's position in the transform chain: its own and earlier codemods'
 * transforms applied, later codemods' not. Exported as
 * `reviewFindingsBeforeTransform`, it receives the content before its own
 * transform instead.
 */
export type ReviewFindingsFn = (
  source: string,
  filePath: string,
  relativePath: string,
  targetPath: string,
) => Promise<LlmReviewFinding[]> | LlmReviewFinding[];

/** The project a project transform reads, as every per-file transform left it. */
export interface ProjectFiles {
  /** Absolute project directory. */
  root: string;
  /** Project-relative paths of the files the runner walks, posix-separated. */
  paths: readonly string[];
  /**
   * Read a file as every per-file transform and every earlier project transform left it.
   * @param relativePath - Path relative to the project directory; may leave it with `..`
   * @returns The file's contents, or undefined when it does not exist or is not a file
   */
  read(relativePath: string): string | undefined;
  /**
   * Whether a file or directory exists, after the changes of earlier project transforms.
   * @param relativePath - Path relative to the project directory; may leave it with `..`
   * @returns Whether it exists
   */
  exists(relativePath: string): boolean;
}

/** What a project transform changes, by paths relative to the project directory. */
export interface ProjectChanges {
  /** New contents by path; a missing file is created. */
  writes?: Record<string, string>;
  /** Files to delete. */
  deletes?: string[];
  /**
   * Deleted files whose code now lives in a written file, by deleted path: findings on a deleted
   * file are reported at the line of that file their excerpt moved to.
   */
  mergedInto?: Record<string, string>;
  /** Follow-up steps for the user. */
  warnings?: string[];
  /** Code the transform left for a manual migration, reviewed with the codemod's `prompt`. */
  findings?: LlmReviewFinding[];
}

/**
 * Transform exported as `transformProject`, for a migration that reads or changes several
 * files at once: it runs after every per-file transform, on their results.
 */
export type ProjectTransformFn = (
  project: ProjectFiles,
) => Promise<ProjectChanges> | ProjectChanges;

/** A batch of files an LLM should review for one codemod, with its prompt. */
export interface LlmReview {
  /** Codemod id that flagged these files. */
  codemodId: string;
  /** Prompt describing the migration for an LLM. */
  prompt: string;
  /** Files (relative to the target) that matched a suspicious pattern. */
  files: string[];
  /** Optional file-local findings produced by the codemod script. */
  findings?: LlmReviewFinding[];
}

/**
 * JSON output written to stdout by the sdk-codemod CLI.
 */
export interface RunOutput {
  runner: RunnerMetadata;
  codemodsApplied: number;
  codemodsSkipped: number;
  /** Files a codemod changed or created. */
  filesModified: string[];
  /** Files a codemod deleted. */
  filesDeleted: string[];
  warnings: string[];
  errors: Array<{ codemodId: string; message: string }>;
  /** Files flagged for LLM-assisted review, grouped by codemod. */
  llmReviews: LlmReview[];
}
