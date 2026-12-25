import * as fs from "node:fs";
import * as url from "node:url";
import { parse, Lang } from "@ast-grep/napi";
import { color, renderFor, type StyleFn } from "@tailor-platform/shared/color";
import { structuredPatch } from "diff";
import * as path from "pathe";
import picomatch from "picomatch";
import { takesSeparateGlobalValue } from "./command-line-pattern";
import { lineOfIndex, movedIndex, prefixLengths } from "./moved-text";
import { sourceArrayElements, sourceStaticStringContent } from "./source-strings";
import { TAILOR_CLI_VALUE_FLAG_SET } from "./tailor-cli-tokens";
import { shouldSkipDirectory, SOURCE_EXTENSIONS, walkFiles } from "./walk-files";
import type {
  CodemodPackage,
  CodemodPattern,
  CodemodPatternGroup,
  LlmReview,
  LlmReviewFinding,
  ProjectChanges,
  ProjectFiles,
  ProjectTransformFn,
  ReviewFindingsFn,
} from "./types";
import type { NapiConfig, SgNode } from "@ast-grep/napi";

/**
 * A transform function that receives source text, its absolute file path, and
 * the absolute project directory being transformed, and returns modified
 * source or null if no changes are needed.
 *
 * For AST-based transforms, parse with ast-grep:
 * ```typescript
 * import { parse, Lang } from "@ast-grep/napi";
 * export default function transform(source: string): string | null {
 *   const root = parse(Lang.TypeScript, source).root();
 *   // ... findAll, replace, commitEdits
 * }
 * ```
 *
 * For text-based transforms (e.g., JSON):
 * ```typescript
 * export default function transform(source: string, filePath: string): string | null {
 *   const json = JSON.parse(source);
 *   json.key = "newValue";
 *   return JSON.stringify(json, null, 2);
 * }
 * ```
 */
export type TransformFn = (
  source: string,
  filePath: string,
  targetPath: string,
) => Promise<string | null> | string | null;

/** Result of running codemods on a project. */
export interface CodemodRunResult {
  changed: boolean;
  /** Absolute paths of the files the codemods changed or created. */
  filesModified: string[];
  /** Absolute paths of the files the codemods deleted. */
  filesDeleted: string[];
  warnings: string[];
  /** IDs of codemods that actually produced changes in at least one file. */
  appliedCodemodIds: Set<string>;
  /** Files flagged for LLM-assisted review, grouped by codemod. */
  llmReviews: LlmReview[];
}

/** Default file patterns for TypeScript files. */
const DEFAULT_FILE_PATTERNS = ["**/*.{ts,tsx,mts,cts}"];

const SOURCE_STRING_FRAGMENT_SEPARATOR = "\0";

function nodeKindsRule(kinds: string[], extra: NapiConfig["rule"][] = []): NapiConfig {
  return { rule: { any: [...kinds.map((kind) => ({ kind })), ...extra] } };
}

const MASKED_SOURCE_NODES = nodeKindsRule(
  ["comment", "string", "regex", "jsx_text"],
  [
    { kind: "string_fragment", not: { inside: { kind: "string" } } },
    // A kind rule matches named nodes only, and the `string` type keyword is an unnamed "string".
    { kind: "predefined_type", regex: "^string$" },
  ],
);
const SOURCE_STRING_NODES = nodeKindsRule(["arguments", "array", "string", "template_string"]);
const SOURCE_TEXT_NODES = nodeKindsRule(["comment", "jsx_text"]);
const SOURCE_CLI_BINARY_RE =
  /^(?:(?:.*[\\/])?tailor(?:\.(?:cmd|ps1|exe))?|(?:.*[\\/])?tailor-sdk(?:@[^\s'"`;|&)]+)?(?:\.(?:cmd|ps1|exe))?|@tailor-platform\/sdk(?:@[^\s'"`;|&)]+)?)$/;

/**
 * Matches the target-relative paths of the files `runCodemods` applies `codemod` to.
 * @param codemod - Codemod whose file patterns decide
 * @returns Whether a target-relative path is one of those files
 */
export function codemodFileMatcher(codemod: CodemodPackage): (relativePath: string) => boolean {
  const matches = picomatch(codemod.filePatterns ?? DEFAULT_FILE_PATTERNS, { dot: true });
  return (relativePath) =>
    !relativePath.split("/").slice(0, -1).some(shouldSkipDirectory) && matches(relativePath);
}

function writeDiffLine(line: string, style?: StyleFn): void {
  process.stderr.write(renderFor(process.stderr, `${style ? style(line) : line}\n`));
}

/**
 * Print a colorized unified diff for a single file to stderr.
 * @param filePath - Absolute path to the file
 * @param before - Original content
 * @param after - Transformed content
 */
function printDiff(filePath: string, before: string | null, after: string | null): void {
  const patch = structuredPatch(filePath, filePath, before ?? "", after ?? "", "", "", {
    context: 3,
  });
  if (patch.hunks.length === 0) return;

  writeDiffLine("");
  writeDiffLine(`--- ${before === null ? "/dev/null" : filePath}`, color.bold);
  writeDiffLine(`+++ ${after === null ? "/dev/null" : filePath}`, color.bold);

  for (const hunk of patch.hunks) {
    writeDiffLine(
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      color.cyan,
    );
    for (const line of hunk.lines) {
      if (line.startsWith("+")) {
        writeDiffLine(line, color.green);
      } else if (line.startsWith("-")) {
        writeDiffLine(line, color.red);
      } else {
        writeDiffLine(line);
      }
    }
  }
}

/**
 * Load a transform module from a TypeScript file path.
 * Expects the module to export a per-file TransformFn as its default export, a
 * ProjectTransformFn as `transformProject`, or both.
 * @param scriptPath - Absolute path to the transform script
 * @returns The transform functions and optional review detectors
 */
async function loadTransformModule(scriptPath: string): Promise<{
  transform?: TransformFn;
  transformProject?: ProjectTransformFn;
  reviewFindings?: ReviewFindingsFn;
  reviewFindingsBeforeTransform?: ReviewFindingsFn;
}> {
  const mod = await import(url.pathToFileURL(scriptPath).href);
  const transform = typeof mod.default === "function" ? (mod.default as TransformFn) : undefined;
  const transformProject =
    typeof mod.transformProject === "function"
      ? (mod.transformProject as ProjectTransformFn)
      : undefined;
  if (!transform && !transformProject) {
    throw new Error(
      `Transform at ${scriptPath} exports neither a default transform function nor transformProject`,
    );
  }
  return {
    transform,
    transformProject,
    reviewFindings:
      typeof mod.reviewFindings === "function"
        ? (mod.reviewFindings as ReviewFindingsFn)
        : undefined,
    reviewFindingsBeforeTransform:
      typeof mod.reviewFindingsBeforeTransform === "function"
        ? (mod.reviewFindingsBeforeTransform as ReviewFindingsFn)
        : undefined,
  };
}

/** A loaded transform with its file matcher. */
interface LoadedTransform {
  id: string;
  /** Undefined for codemod-less ("manual") entries that ship only guidance. */
  transform?: TransformFn;
  transformProject?: ProjectTransformFn;
  reviewFindings?: ReviewFindingsFn;
  reviewFindingsBeforeTransform?: ReviewFindingsFn;
  matches: (relativePath: string) => boolean;
  legacyPatterns: CodemodPatternGroup[];
  sourceStringLegacyPatterns: CodemodPatternGroup[];
  sourceTextLegacyPatterns: CodemodPatternGroup[];
  suspiciousPatterns: CodemodPatternGroup[];
  sourceStringSuspiciousPatterns: CodemodPatternGroup[];
  jsonStringSuspiciousPatterns: CodemodPatternGroup[];
  prompt?: string;
  reviewSupersededBy: string[];
}

type ResidualEntry = {
  residual: string;
  sourceString: string | null;
  sourceText: string | null;
  jsonStrings: string[] | null;
};

function parseSourceForResidualMatching(relative: string, content: string): SgNode | null {
  if (!SOURCE_EXTENSIONS.has(path.extname(relative).toLowerCase())) return null;
  try {
    return parse(sourceLang(relative), content).root();
  } catch {
    return null;
  }
}

const SOURCE_STRING_OPAQUE_VALUE = "\u0001";

function sourceStringEscapeForResidualMatching(escape: string): string {
  if (/^\\[nr]$/.test(escape)) return "\n";
  if (/^\\(?:[tvf]|\r\n|\r|\n)$/.test(escape)) return " ";
  if (/^\\[\\"'`/]$/.test(escape)) return escape.slice(1);
  return SOURCE_STRING_OPAQUE_VALUE;
}

function sourceStringFragmentGapForResidualMatching(gap: string): string {
  return /^\s+$/.test(gap) ? " " : SOURCE_STRING_FRAGMENT_SEPARATOR;
}

function isRawTemplate(node: SgNode): boolean {
  const parent = node.parent();
  return parent?.kind() === "call_expression" && parent.field("function")?.text() === "String.raw";
}

function sourceStringNodeContentForResidualMatching(node: SgNode, content: string): string | null {
  const raw = isRawTemplate(node);
  const parts: string[] = [];
  let previousEnd: number | null = null;
  let pending = "";
  let hasFragment = false;

  for (const child of node.children()) {
    const kind = child.kind();
    if (
      kind !== "string_fragment" &&
      kind !== "escape_sequence" &&
      kind !== "template_substitution"
    ) {
      continue;
    }

    const range = child.range();
    if (previousEnd != null && range.start.index > previousEnd) {
      pending += sourceStringFragmentGapForResidualMatching(
        content.slice(previousEnd, range.start.index),
      );
    }
    previousEnd = range.end.index;

    if (kind === "string_fragment" || (raw && kind === "escape_sequence")) {
      if (hasFragment) parts.push(pending);
      pending = "";
      hasFragment = true;
      parts.push(child.text());
    } else if (kind === "escape_sequence") {
      pending += sourceStringEscapeForResidualMatching(child.text());
    } else {
      pending += SOURCE_STRING_OPAQUE_VALUE;
    }
  }

  return hasFragment ? parts.join("") : null;
}

function sourceStringContentForResidualMatching(root: SgNode, content: string): string {
  const sourceStrings: string[] = [];
  const valueArgumentIds = new Set<number>();
  // findAll returns preorder, so an array's value arguments are recorded before its strings.
  for (const node of root.findAll(SOURCE_STRING_NODES)) {
    const kind = node.kind();
    if (kind === "arguments") {
      const value = sourceArgumentsCommandContent(node, content);
      if (value != null) sourceStrings.push(value);
    } else if (kind === "array") {
      const command = sourceArrayCommand(node, content);
      for (const id of command.valueArgumentIds) valueArgumentIds.add(id);
      if (command.values.length >= 2) sourceStrings.push(command.values.join(" "));
    } else if (
      !valueArgumentIds.has(node.id()) ||
      !sourceStaticStringContent(node, content)?.includes("tailor-sdk")
    ) {
      const sourceString = sourceStringNodeContentForResidualMatching(node, content);
      if (sourceString != null) sourceStrings.push(sourceString);
    }
  }
  return sourceStrings.join(SOURCE_STRING_FRAGMENT_SEPARATOR);
}

function jsonStringValuesForResidualMatching(relative: string, content: string): string[] | null {
  if (path.extname(relative).toLowerCase() !== ".json") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }

  const strings: string[] = [];
  const pending: unknown[] = [parsed];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      strings.push(value);
    } else if (value !== null && typeof value === "object") {
      const children = Object.values(value);
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
    }
  }
  return strings;
}

function sourceTextContentForResidualMatching(root: SgNode): string {
  return root
    .findAll(SOURCE_TEXT_NODES)
    .map((node) => node.text())
    .join(SOURCE_STRING_FRAGMENT_SEPARATOR);
}

function sourceArgumentsCommandContent(node: SgNode, source: string): string | null {
  const args = sourceArrayElements(node);
  const argv = args[1];
  if (argv?.kind() !== "array") return null;
  const executable = sourceStaticStringContent(args[0]!, source);
  if (executable == null) return null;

  const { values } = sourceArrayCommand(argv, source);
  return values.length === 0 ? null : [executable, ...values].join(" ");
}

function sourceArrayCommand(
  node: SgNode,
  source: string,
): { values: string[]; valueArgumentIds: number[] } {
  const values: string[] = [];
  const valueArgumentIds: number[] = [];
  let tailorCli = hasTailorCliExecutable(node, source);
  let previous: string | null = null;
  for (const element of sourceArrayElements(node)) {
    const value = sourceStaticStringContent(element, source);
    if (tailorCli && isSourceCliValueFlag(previous)) {
      valueArgumentIds.push(element.id());
    } else if (value != null) {
      values.push(value);
    }
    tailorCli ||= isSourceCliBinary(value);
    previous = value;
  }
  return { values, valueArgumentIds };
}

function hasTailorCliExecutable(arrayNode: SgNode, source: string): boolean {
  const argumentsNode = arrayNode.parent();
  if (argumentsNode?.kind() !== "arguments") return false;
  const executable = sourceArrayElements(argumentsNode)[0];
  return executable != null && isSourceCliBinary(sourceStaticStringContent(executable, source));
}

function isSourceCliBinary(value: string | null): boolean {
  return value != null && SOURCE_CLI_BINARY_RE.test(value);
}

function isSourceCliValueFlag(value: string | null): boolean {
  return value != null && (TAILOR_CLI_VALUE_FLAG_SET.has(value) || takesSeparateGlobalValue(value));
}

function sourceLang(relative: string): Lang {
  const ext = path.extname(relative).toLowerCase();
  return ext === ".tsx" || ext === ".jsx" || ext === ".js" ? Lang.Tsx : Lang.TypeScript;
}

function isProcessEnvSubscriptKey(node: SgNode): boolean {
  const stringNode = node.kind() === "string_fragment" ? node.parent() : node;
  if (stringNode == null) return false;
  const stringNodeKind = stringNode.kind();
  if (stringNodeKind !== "string" && stringNodeKind !== "template_string") {
    return false;
  }
  const parent = stringNode.parent();
  return parent?.kind() === "subscript_expression" && /^process\.env\s*\[/.test(parent.text());
}

function collectMaskedRanges(root: SgNode): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const node of root.findAll(MASKED_SOURCE_NODES)) {
    if (isProcessEnvSubscriptKey(node)) continue;
    const { start, end } = node.range();
    ranges.push([start.index, end.index]);
  }
  return ranges;
}

function maskSourceNonCode(root: SgNode, content: string): string {
  const chars = content.split("");
  for (const [start, end] of collectMaskedRanges(root)) {
    for (let i = start; i < end && i < chars.length; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  }
  return chars.join("");
}

function isIdentifierChar(char: string | undefined): boolean {
  return char != null && /^[A-Za-z0-9_$]$/.test(char);
}

function matchesPattern(content: string, pattern: CodemodPattern): boolean {
  if (typeof pattern === "string") {
    const checkLeft = isIdentifierChar(pattern[0]);
    const checkRight = isIdentifierChar(pattern.at(-1));
    let index = content.indexOf(pattern);
    while (index !== -1) {
      const before = index > 0 ? content[index - 1] : undefined;
      const after = content[index + pattern.length];
      if ((!checkLeft || !isIdentifierChar(before)) && (!checkRight || !isIdentifierChar(after))) {
        return true;
      }
      index = content.indexOf(pattern, index + 1);
    }
    return false;
  }
  pattern.lastIndex = 0;
  return pattern.test(content);
}

const MATCHED_TEXT_LIMIT = 80;

/** The pattern when it is a string, or the text it matched, on one line. */
function patternLabel(content: string, pattern: CodemodPattern): string {
  if (typeof pattern === "string") return pattern;
  const matched = (content.match(pattern)?.[0] ?? "").replaceAll(/[\s\p{Cc}]+/gu, " ").trim();
  return matched.length > MATCHED_TEXT_LIMIT
    ? `${matched.slice(0, MATCHED_TEXT_LIMIT - 1)}…`
    : matched;
}

/** Resolve a residual pattern against content, returning its label when matched. */
function matchResidualPattern(content: string, pattern: CodemodPatternGroup): string | null {
  if (!Array.isArray(pattern)) {
    return matchesPattern(content, pattern) ? patternLabel(content, pattern) : null;
  }
  return pattern.every((p) => matchesPattern(content, p))
    ? pattern.map((p) => patternLabel(content, p)).join(" + ")
    : null;
}

function matchResidualPatternFragment(
  content: string,
  pattern: CodemodPatternGroup,
): string | null {
  for (const fragment of content.split(SOURCE_STRING_FRAGMENT_SEPARATOR)) {
    const label = matchResidualPattern(fragment, pattern);
    if (label != null) return label;
  }
  return null;
}

function legacyPatternWarnings(
  relative: string,
  content: string,
  sourceStringContent: string | null,
  sourceTextContent: string | null,
  transforms: LoadedTransform[],
): string[] {
  return transforms.flatMap((lt) => {
    const found = new Set(
      lt.legacyPatterns
        .map((p) => matchResidualPattern(content, p))
        .filter((label): label is string => label !== null),
    );
    if (sourceStringContent != null) {
      for (const pattern of lt.sourceStringLegacyPatterns) {
        const label = matchResidualPatternFragment(sourceStringContent, pattern);
        if (label != null) found.add(label);
      }
    }
    if (sourceTextContent != null) {
      for (const pattern of lt.sourceTextLegacyPatterns) {
        const label = matchResidualPatternFragment(sourceTextContent, pattern);
        if (label != null) found.add(label);
      }
    }
    if (found.size === 0) return [];
    return [
      `${relative}: contains ${Array.from(found).join(", ")} but was not migrated automatically (rule: ${lt.id}). Manual migration may be needed.`,
    ];
  });
}

function movedLine(prior: string | null, finding: LlmReviewFinding, content: string): number {
  const source = prior ?? "";
  const lines = source.split("\n");
  const line = lines[finding.line - 1] ?? "";
  const column =
    prefixLengths(finding.excerpt)
      .map((size) => line.indexOf(finding.excerpt.slice(0, size)))
      .find((index) => index !== -1) ?? -1;
  const at =
    column === -1
      ? content.indexOf(finding.excerpt)
      : movedIndex(
          source,
          lines.slice(0, finding.line - 1).reduce((sum, text) => sum + text.length + 1, column),
          line.length - column,
          content,
        );
  return at === -1 ? 1 : lineOfIndex(content, at);
}

function lineRemapper(before: string, after: string): (line: number) => number {
  const hunks = structuredPatch("", "", before, after, "", "", { context: 0 }).hunks;
  const lastLine = Math.max(1, after.split("\n").length - (after.endsWith("\n") ? 1 : 0));
  const map = (line: number): number => {
    let offset = 0;
    for (const hunk of hunks) {
      if (line < hunk.oldStart) break;
      if (hunk.oldLines === 0) {
        offset += hunk.newLines;
        continue;
      }
      if (line < hunk.oldStart + hunk.oldLines) {
        if (hunk.newLines === 0) return hunk.newStart;
        return Math.min(hunk.newStart + (line - hunk.oldStart), hunk.newStart + hunk.newLines - 1);
      }
      offset += hunk.newLines - hunk.oldLines;
    }
    return line + offset;
  };
  return (line: number): number => Math.min(lastLine, Math.max(1, map(line)));
}

function compareReviewFindings(a: LlmReviewFinding, b: LlmReviewFinding): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.message.localeCompare(b.message) ||
    a.excerpt.localeCompare(b.excerpt)
  );
}

function readDiskFile(absolute: string): string | null {
  try {
    return fs.statSync(absolute).isFile() ? fs.readFileSync(absolute, "utf-8") : null;
  } catch {
    return null;
  }
}

/** The project's files as the codemods have changed them so far, before anything is written. */
class ProjectOverlay {
  private readonly originals = new Map<string, string | null>();
  private readonly contents = new Map<string, string | null>();

  constructor(private readonly root: string) {}

  set(absolute: string, original: string | null, content: string | null): void {
    if (!this.originals.has(absolute)) this.originals.set(absolute, original);
    this.contents.set(absolute, content);
  }

  original(absolute: string): string | null {
    return this.originals.has(absolute) ? this.originals.get(absolute)! : readDiskFile(absolute);
  }

  current(absolute: string): string | null {
    return this.contents.has(absolute) ? this.contents.get(absolute)! : readDiskFile(absolute);
  }

  snapshot(): Map<string, string | null> {
    return new Map(this.contents);
  }

  view(paths: ReadonlySet<string>): ProjectFiles {
    return {
      root: this.root,
      paths: [...paths],
      read: (relativePath) => this.current(path.resolve(this.root, relativePath)) ?? undefined,
      exists: (relativePath) => {
        const absolute = path.resolve(this.root, relativePath);
        if (this.contents.has(absolute)) return this.contents.get(absolute) !== null;
        const prefix = `${absolute}/`;
        for (const [file, content] of this.contents) {
          if (content !== null && file.startsWith(prefix)) return true;
        }
        return fs.existsSync(absolute);
      },
    };
  }

  /**
   * Record a project transform's changes.
   * @param changes - The transform's changes
   * @param paths - Project-relative paths of the existing files, kept in step with the changes
   * @returns Whether anything changed
   */
  apply(changes: ProjectChanges, paths: Set<string>): boolean {
    let changed = false;
    for (const [relativePath, content] of Object.entries(changes.writes ?? {})) {
      const absolute = path.resolve(this.root, relativePath);
      if (this.current(absolute) === content) continue;
      this.set(absolute, readDiskFile(absolute), content);
      this.track(absolute, paths, true);
      changed = true;
    }
    for (const relativePath of changes.deletes ?? []) {
      const absolute = path.resolve(this.root, relativePath);
      if (this.current(absolute) === null) continue;
      this.set(absolute, readDiskFile(absolute), null);
      this.track(absolute, paths, false);
      changed = true;
    }
    return changed;
  }

  private track(absolute: string, paths: Set<string>, present: boolean): void {
    const relative = path.relative(this.root, absolute);
    if (relative.startsWith("../")) return;
    if (present) paths.add(relative);
    else paths.delete(relative);
  }

  /**
   * Write the changes, every written file before any deletion, or print them as diffs in a dry run.
   * @param dryRun - Whether to print instead of writing
   * @returns The absolute paths of the changed or created files and of the deleted files
   */
  async commit(dryRun: boolean): Promise<{ filesModified: string[]; filesDeleted: string[] }> {
    const changed = [...this.contents].filter(
      ([absolute, content]) => content !== (this.originals.get(absolute) ?? null),
    );
    const filesModified = changed.flatMap(([absolute, content]) =>
      content === null ? [] : [absolute],
    );
    const filesDeleted = changed.flatMap(([absolute, content]) =>
      content === null ? [absolute] : [],
    );
    for (const [absolute, content] of changed) {
      if (dryRun) printDiff(absolute, this.originals.get(absolute) ?? null, content);
    }
    if (dryRun) return { filesModified, filesDeleted };
    for (const [absolute, content] of changed) {
      if (content === null) continue;
      await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
      await fs.promises.writeFile(absolute, content, "utf-8");
    }
    for (const absolute of filesDeleted) await fs.promises.rm(absolute, { force: true });
    return { filesModified, filesDeleted };
  }
}

interface RunnableCodemod {
  codemod: CodemodPackage;
  scriptPath?: string;
}

async function loadTransforms(codemods: RunnableCodemod[]): Promise<LoadedTransform[]> {
  const loaded: LoadedTransform[] = [];
  for (const { codemod, scriptPath } of codemods) {
    const loadedModule = scriptPath ? await loadTransformModule(scriptPath) : undefined;
    loaded.push({
      id: codemod.id,
      transform: loadedModule?.transform,
      transformProject: loadedModule?.transformProject,
      reviewFindings: loadedModule?.reviewFindings,
      reviewFindingsBeforeTransform: loadedModule?.reviewFindingsBeforeTransform,
      matches: codemodFileMatcher(codemod),
      legacyPatterns: codemod.legacyPatterns ?? [],
      sourceStringLegacyPatterns: codemod.sourceStringLegacyPatterns ?? [],
      sourceTextLegacyPatterns: codemod.sourceTextLegacyPatterns ?? [],
      suspiciousPatterns: codemod.suspiciousPatterns ?? [],
      sourceStringSuspiciousPatterns: codemod.sourceStringSuspiciousPatterns ?? [],
      jsonStringSuspiciousPatterns: codemod.jsonStringSuspiciousPatterns ?? [],
      prompt: codemod.prompt,
      reviewSupersededBy: codemod.reviewSupersededBy ?? [],
    });
  }
  return loaded;
}

/** What a run collects across its phases. */
interface CodemodRunState {
  /** Absolute project directory. */
  targetPath: string;
  overlay: ProjectOverlay;
  /** Project-relative paths of the files found, in walk order. */
  walked: string[];
  warningsByFile: Map<string, string[]>;
  projectWarnings: string[];
  appliedCodemodIds: Set<string>;
  suspiciousByCodemod: Map<string, Set<string>>;
  findingsByCodemod: Map<string, LlmReviewFinding[]>;
}

/** A file after every per-file transform that matches it. */
interface TransformedFile {
  relative: string;
  absolute: string;
  content: string;
}

/** The text of a file right before and right after one codemod. */
interface ReviewTarget {
  lt: LoadedTransform;
  input: string;
  snapshot: string;
}

function residualReader(
  relative: string,
  transforms: LoadedTransform[],
): (content: string) => ResidualEntry {
  const needsJsonStrings = transforms.some((lt) => lt.jsonStringSuspiciousPatterns.length > 0);
  const needsSourceText = transforms.some((lt) => lt.sourceTextLegacyPatterns.length > 0);
  const entries = new Map<string, ResidualEntry>();
  return (content) => {
    let entry = entries.get(content);
    if (!entry) {
      const root = parseSourceForResidualMatching(relative, content);
      entry = {
        residual: root ? maskSourceNonCode(root, content) : content,
        sourceString: root ? sourceStringContentForResidualMatching(root, content) : null,
        sourceText: root && needsSourceText ? sourceTextContentForResidualMatching(root) : null,
        jsonStrings: needsJsonStrings
          ? jsonStringValuesForResidualMatching(relative, content)
          : null,
      };
      entries.set(content, entry);
    }
    return entry;
  };
}

function hasSuspiciousPatterns(lt: LoadedTransform): boolean {
  return (
    lt.suspiciousPatterns.length > 0 ||
    lt.sourceStringSuspiciousPatterns.length > 0 ||
    lt.jsonStringSuspiciousPatterns.length > 0
  );
}

function matchesSuspiciousPattern(lt: LoadedTransform, entry: ResidualEntry): boolean {
  const { residual, sourceString, jsonStrings } = entry;
  const matchesAny = (content: string, patterns: CodemodPatternGroup[]) =>
    patterns.some((pattern) => matchResidualPattern(content, pattern) !== null);
  const readsJsonStrings = jsonStrings != null && lt.jsonStringSuspiciousPatterns.length > 0;
  return (
    (!readsJsonStrings && matchesAny(residual, lt.suspiciousPatterns)) ||
    (sourceString != null && matchesAny(sourceString, lt.sourceStringSuspiciousPatterns)) ||
    (jsonStrings != null &&
      jsonStrings.some((value) => matchesAny(value, lt.jsonStringSuspiciousPatterns)))
  );
}

async function detectFindings(
  targetPath: string,
  file: TransformedFile,
  target: ReviewTarget,
): Promise<LlmReviewFinding[]> {
  const { lt, input, snapshot } = target;
  const detectors = [
    { detect: lt.reviewFindingsBeforeTransform, reviewed: input },
    { detect: lt.reviewFindings, reviewed: snapshot },
  ];
  const detected: LlmReviewFinding[] = [];
  for (const { detect, reviewed } of detectors) {
    if (!detect) continue;
    const findings = await detect(reviewed, file.absolute, file.relative, targetPath);
    if (reviewed === file.content || findings.length === 0) {
      detected.push(...findings);
      continue;
    }
    const remap = lineRemapper(reviewed, file.content);
    detected.push(...findings.map((finding) => ({ ...finding, line: remap(finding.line) })));
  }
  return detected;
}

function addReview(
  state: CodemodRunState,
  codemodId: string,
  review: { files: string[]; findings: LlmReviewFinding[] },
): void {
  if (review.files.length > 0) {
    const files = state.suspiciousByCodemod.get(codemodId) ?? new Set();
    for (const file of review.files) files.add(file);
    state.suspiciousByCodemod.set(codemodId, files);
  }
  if (review.findings.length > 0) {
    const findings = state.findingsByCodemod.get(codemodId) ?? [];
    findings.push(...review.findings);
    state.findingsByCodemod.set(codemodId, findings);
  }
}

async function transformFile(
  state: CodemodRunState,
  relative: string,
  transforms: LoadedTransform[],
): Promise<void> {
  const absolute = path.resolve(state.targetPath, relative);
  let original: string;
  try {
    original = await fs.promises.readFile(absolute, "utf-8");
  } catch {
    return;
  }

  let content = original;
  const reviewTargets: ReviewTarget[] = [];
  for (const lt of transforms) {
    const input = content;
    const result = await lt.transform?.(content, absolute, state.targetPath);
    if (result != null) {
      content = result;
      state.appliedCodemodIds.add(lt.id);
    }
    if (lt.prompt) reviewTargets.push({ lt, input, snapshot: content });
  }
  if (content !== original) state.overlay.set(absolute, original, content);

  const residualFor = residualReader(relative, transforms);
  const { residual, sourceString, sourceText } = residualFor(content);
  state.warningsByFile.set(
    relative,
    legacyPatternWarnings(relative, residual, sourceString, sourceText, transforms),
  );

  for (const target of reviewTargets) {
    const { lt, snapshot } = target;
    const findings = await detectFindings(
      state.targetPath,
      { relative, absolute, content },
      target,
    );
    const files = findings.map((finding) => finding.file);
    if (hasSuspiciousPatterns(lt) && matchesSuspiciousPattern(lt, residualFor(snapshot))) {
      files.push(relative);
    }
    addReview(state, lt.id, { files, findings });
  }
}

/** What the project transforms did to the results of the per-file transforms. */
interface ProjectPhase {
  /** Overlay contents before the first project transform. */
  afterPerFile: Map<string, string | null>;
  /** Deleted files and the file each one's content moved into. */
  mergedInto: Map<string, string>;
  findingsByCodemod: Map<string, LlmReviewFinding[]>;
}

async function applyProjectTransforms(
  state: CodemodRunState,
  loaded: LoadedTransform[],
): Promise<void> {
  const { overlay } = state;
  const projectTransforms = loaded.filter((lt) => lt.transformProject);
  if (projectTransforms.length === 0) return;

  const phase: ProjectPhase = {
    afterPerFile: overlay.snapshot(),
    mergedInto: new Map(),
    findingsByCodemod: new Map(),
  };
  const paths = new Set(state.walked);
  for (const lt of projectTransforms) {
    const changes = await lt.transformProject!(overlay.view(paths));
    if (overlay.apply(changes, paths)) state.appliedCodemodIds.add(lt.id);
    state.projectWarnings.push(...(changes.warnings ?? []));
    for (const [from, to] of Object.entries(changes.mergedInto ?? {})) {
      phase.mergedInto.set(from, to);
    }
    if (changes.findings && changes.findings.length > 0) {
      phase.findingsByCodemod.set(lt.id, [
        ...(phase.findingsByCodemod.get(lt.id) ?? []),
        ...changes.findings,
      ]);
    }
  }
  relocateReviews(state, phase);
}

function relocateFinding(
  state: CodemodRunState,
  phase: ProjectPhase,
  finding: LlmReviewFinding,
  origin: "per-file" | "project",
): LlmReviewFinding[] {
  const { overlay, targetPath } = state;
  const absolute = path.resolve(targetPath, finding.file);
  const final = overlay.current(absolute);
  const prior = phase.afterPerFile.get(absolute) ?? overlay.original(absolute);
  if (final === null) {
    const target = phase.mergedInto.get(finding.file);
    const content = target && overlay.current(path.resolve(targetPath, target));
    if (!target || !content) return [];
    return [{ ...finding, file: target, line: movedLine(prior, finding, content) }];
  }
  if (origin === "project" || prior === null || prior === final) return [finding];
  return [{ ...finding, line: lineRemapper(prior, final)(finding.line) }];
}

function relocateReviews(state: CodemodRunState, phase: ProjectPhase): void {
  const { findingsByCodemod, suspiciousByCodemod } = state;
  const { mergedInto } = phase;
  const isDeleted = (relative: string) =>
    state.overlay.current(path.resolve(state.targetPath, relative)) === null;

  for (const [codemodId, findings] of findingsByCodemod) {
    findingsByCodemod.set(
      codemodId,
      findings.flatMap((finding) => relocateFinding(state, phase, finding, "per-file")),
    );
  }
  for (const [codemodId, findings] of phase.findingsByCodemod) {
    findingsByCodemod.set(codemodId, [
      ...(findingsByCodemod.get(codemodId) ?? []),
      ...findings.flatMap((finding) => relocateFinding(state, phase, finding, "project")),
    ]);
    if (!suspiciousByCodemod.has(codemodId)) suspiciousByCodemod.set(codemodId, new Set());
  }
  for (const relative of state.walked) {
    if (isDeleted(relative) && !mergedInto.has(relative)) state.warningsByFile.delete(relative);
  }
  for (const [codemodId, files] of suspiciousByCodemod) {
    const relocated = new Set(
      [...files].flatMap((file) => (!isDeleted(file) ? [file] : (mergedInto.get(file) ?? []))),
    );
    for (const finding of findingsByCodemod.get(codemodId) ?? []) relocated.add(finding.file);
    if (relocated.size === 0) suspiciousByCodemod.delete(codemodId);
    else suspiciousByCodemod.set(codemodId, relocated);
  }
}

function buildLlmReviews(state: CodemodRunState, loaded: LoadedTransform[]): LlmReview[] {
  const llmReviews: LlmReview[] = [];
  const loadedIds = new Set(loaded.map((lt) => lt.id));
  for (const lt of loaded) {
    if (!lt.prompt) continue;
    if (lt.reviewSupersededBy.some((id) => loadedIds.has(id))) continue;
    if (
      hasSuspiciousPatterns(lt) ||
      lt.reviewFindings ||
      lt.reviewFindingsBeforeTransform ||
      lt.transformProject
    ) {
      // File-scoped: only surface when a suspicious pattern actually matched.
      const files = state.suspiciousByCodemod.get(lt.id);
      // Sort for deterministic output regardless of filesystem traversal order.
      if (files) {
        const findings = state.findingsByCodemod.get(lt.id)?.toSorted(compareReviewFindings);
        llmReviews.push({
          codemodId: lt.id,
          prompt: lt.prompt,
          files: Array.from(files).toSorted(),
          ...(findings && findings.length > 0 ? { findings } : {}),
        });
      }
    } else if (lt.legacyPatterns.length === 0) {
      // Codemod-less manual change with no pattern to scope by: surface as
      // project-wide guidance (legacyPattern-only entries warn instead).
      llmReviews.push({ codemodId: lt.id, prompt: lt.prompt, files: [] });
    }
  }
  return llmReviews;
}

/**
 * Run multiple codemods on a project directory using in-memory chaining.
 * Each file is processed through all transforms whose filePatterns match it.
 * Later transforms see earlier transforms' output — even in dry-run mode.
 * Review detection (reviewFindings and suspicious patterns) runs against each
 * codemod's own position in the transform chain, so a later codemod's rewrite
 * cannot hide an earlier codemod's findings.
 *
 * Transforms exported as `transformProject` then run in order on the results, and may
 * create and delete files. Nothing is written until every transform has run.
 *
 * In dry-run mode, colorized diffs are printed to stderr.
 * @param codemods - Codemod packages to run (with resolved script paths)
 * @param targetPath - Project directory to transform
 * @param dryRun - Whether to preview changes without writing
 * @returns Combined result of all codemod executions
 */
export async function runCodemods(
  codemods: RunnableCodemod[],
  targetPath: string,
  dryRun: boolean,
): Promise<CodemodRunResult> {
  const loaded = await loadTransforms(codemods);
  const absoluteTargetPath = path.resolve(targetPath);
  const state: CodemodRunState = {
    targetPath: absoluteTargetPath,
    overlay: new ProjectOverlay(absoluteTargetPath),
    walked: [],
    warningsByFile: new Map(),
    projectWarnings: [],
    appliedCodemodIds: new Set(),
    suspiciousByCodemod: new Map(),
    findingsByCodemod: new Map(),
  };

  const seen = new Set<string>();
  for await (const relative of walkFiles(targetPath)) {
    const absolute = path.resolve(targetPath, relative);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    state.walked.push(relative);

    const matchedTransforms = loaded.filter((lt) => lt.matches(relative));
    if (matchedTransforms.length > 0) await transformFile(state, relative, matchedTransforms);
  }
  await applyProjectTransforms(state, loaded);

  const { filesModified, filesDeleted } = await state.overlay.commit(dryRun);
  return {
    changed: filesModified.length > 0 || filesDeleted.length > 0,
    filesModified,
    filesDeleted,
    warnings: [
      ...state.walked.flatMap((relative) => state.warningsByFile.get(relative) ?? []),
      ...state.projectWarnings,
    ],
    appliedCodemodIds: state.appliedCodemodIds,
    llmReviews: buildLlmReviews(state, loaded),
  };
}
