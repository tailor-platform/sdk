/**
 * Stack trace parsing, sourcemap-based source identification, and
 * formatted error display for the function run command.
 *
 * The platform runtime automatically applies inline sourcemaps to V8
 * stack traces, so a frame already names its source file, as a URL, and
 * the original position. This module finds the sourcemap's entry for that
 * file, then produces human-readable output with file paths and code snippets.
 */

import * as fs from "node:fs";
import { TraceMap, generatedPositionFor, originalPositionFor } from "@jridgewell/trace-mapping";
import * as path from "pathe";
import { isDependencySource } from "#/cli/bundler/sourcemap-sources";
import { getConfiguredEditorCommand } from "#/cli/ui/editor";
import { styles } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";

/** A single frame parsed from a V8 stack trace */
export interface StackFrame {
  /** Function name (e.g. "M", "Object.body", "<anonymous>") */
  functionName: string;
  /** File URL (e.g. "file:///src/resolvers/add.ts") */
  file: string;
  /** Line number (1-based) */
  line: number;
  /** Column number (1-based) */
  column: number;
}

/** Result of parsing a V8 stack trace string */
export interface ParsedStackTrace {
  /** Error message with rpc prefix stripped */
  errorMessage: string;
  /** Parsed stack frames (only file:/// frames) */
  frames: StackFrame[];
}

// Matches: "    at functionName (file:///path:line:col)"
// Or:      "    at file:///path:line:col", "    at async file:///path:line:col"
const STACK_FRAME_REGEX = /^\s+at\s+(?:(.+?)\s+\()?(async\s+)?(file:\/\/\/.+?):(\d+):(\d+)\)?$/;

// The rpc error prefix added by the platform
const RPC_ERROR_PREFIX = "rpc error: code = Aborted desc = ";

/**
 * Parse a V8 stack trace string into structured frames.
 * Only frames with `file:///` URLs are included (eval frames are skipped).
 * @param error - Raw error string potentially containing a V8 stack trace
 * @returns Parsed error message and stack frames
 */
export function parseStackTrace(error: string): ParsedStackTrace {
  const lines = error.split("\n");

  const messageLines: string[] = [];
  const frameLines: string[] = [];

  for (const line of lines) {
    if (/^\s+at\s+/.test(line)) {
      frameLines.push(line);
    } else if (frameLines.length === 0) {
      messageLines.push(line);
    }
  }

  let errorMessage = messageLines.join("\n");

  if (errorMessage.startsWith(RPC_ERROR_PREFIX)) {
    errorMessage = errorMessage.slice(RPC_ERROR_PREFIX.length);
  }

  const frames: StackFrame[] = [];
  for (const line of frameLines) {
    const match = STACK_FRAME_REGEX.exec(line);
    if (match) {
      frames.push({
        functionName: match[1] || `${match[2] ?? ""}<anonymous>`,
        file: assertDefined(match[3], "stack frame file missing"),
        line: Number(assertDefined(match[4], "stack frame line missing")),
        column: Number(assertDefined(match[5], "stack frame column missing")),
      });
    }
  }

  return { errorMessage, frames };
}

const INLINE_SOURCEMAP_REGEX =
  /\/\/[#@]\s*sourceMappingURL=data:application\/json[^,]*;base64,(.+)$/m;

/** Original source position resolved from a sourcemap */
interface MappedSourcePosition {
  source: string;
  line: number;
  column: number;
  name: string | null;
}

/** A stack frame mapped back to original source */
export interface MappedStackFrame {
  /** The original parsed frame */
  original: StackFrame;
  /** Mapped source position, or null unless exactly one source matches the frame */
  mapped: MappedSourcePosition | null;
}

/**
 * Extract an inline sourcemap from bundled code and return a TraceMap.
 * @param bundledCode - Bundled JavaScript code potentially containing an inline sourcemap
 * @returns TraceMap instance, or null if no valid inline sourcemap is found
 */
export function extractInlineSourcemap(bundledCode: string): TraceMap | null {
  const match = INLINE_SOURCEMAP_REGEX.exec(bundledCode);
  if (!match) return null;

  try {
    const decoded = Buffer.from(
      assertDefined(match[1], "sourcemap base64 data missing"),
      "base64",
    ).toString("utf-8");
    const rawSourceMap = JSON.parse(decoded);
    return new TraceMap(rawSourceMap);
  } catch {
    return null;
  }
}

/**
 * Resolve a sourcemap source, or a frame's file, the way the platform runtime
 * names sources: against the URL of the script, which is at the root.
 * @param value - Path from a sourcemap's `sources`, or a file URL
 * @returns Normalized URL, or undefined when it cannot be parsed
 */
function sourceUrl(value: string): string | undefined {
  return URL.parse(value, "file:///")?.href;
}

/**
 * Find the sourcemap's sources that a frame names. Sources in different parent
 * directories can share a URL, because `..` stops at the root.
 * @param frame - Parsed stack frame
 * @param traceMap - TraceMap from inline sourcemap
 * @returns Distinct sources with the frame's URL
 */
function sourcesNamedBy(frame: StackFrame, traceMap: TraceMap): string[] {
  const frameUrl = sourceUrl(frame.file);
  return [...new Set(traceMap.sources)].filter(
    (source): source is string => source != null && sourceUrl(source) === frameUrl,
  );
}

/**
 * Map parsed stack frames to the sourcemap's source that each frame names.
 *
 * A frame of code that the sourcemap leaves out, such as a deployed
 * function's generated entry, names no source and stays unmapped. A frame that
 * two sources with the same URL match stays unmapped too, since either can be
 * its file.
 * @param frames - Parsed stack frames (positions are already original source positions)
 * @param traceMap - TraceMap from inline sourcemap, or null
 * @returns Frames with identified source files
 */
export function mapStackFrames(
  frames: StackFrame[],
  traceMap: TraceMap | null,
): MappedStackFrame[] {
  return frames.map((frame) => {
    if (!traceMap) {
      return { original: frame, mapped: null };
    }

    try {
      const matches: string[] = [];
      for (const source of sourcesNamedBy(frame, traceMap)) {
        const genPos = generatedPositionFor(traceMap, {
          source,
          line: frame.line,
          column: frame.column - 1, // V8 is 1-based, trace-mapping is 0-based
        });

        if (genPos.line == null) continue;

        // generatedPositionFor also returns an earlier column of the line:
        // accept only a source mapped at this exact position.
        const origPos = originalPositionFor(traceMap, {
          line: genPos.line,
          column: genPos.column,
        });
        if (
          origPos.source !== source ||
          origPos.line !== frame.line ||
          origPos.column !== frame.column - 1
        ) {
          continue;
        }

        matches.push(source);
      }

      const [source] = matches;
      if (source === undefined || matches.length > 1) return { original: frame, mapped: null };

      return {
        original: frame,
        mapped: {
          source,
          line: frame.line,
          column: frame.column,
          name: null,
        },
      };
    } catch {
      return { original: frame, mapped: null };
    }
  });
}

/**
 * Detect the URI scheme for opening files based on VISUAL/EDITOR env vars.
 * @returns "vscode" if the editor looks like VS Code, otherwise null (use file://)
 */
function detectEditorScheme(): string | null {
  const editor = getConfiguredEditorCommand() ?? "";
  if (/\bcode\b/.test(editor)) return "vscode";
  return null;
}

/**
 * Wrap text in an OSC 8 terminal hyperlink.
 * @param uri - URI to open when the link is clicked
 * @param text - Visible text displayed in the terminal
 * @returns Escaped string with OSC 8 sequences
 */
function osc8Link(uri: string, text: string): string {
  return `\x1b]8;;${uri}\x07${text}\x1b]8;;\x07`;
}

/**
 * Build a clickable terminal link for a source location.
 * Uses vscode:// URI if the editor is VS Code, otherwise file:// URI.
 * @param displayPath - Path to display in the terminal
 * @param absolutePath - Absolute file path for the URI
 * @param line - 1-based line number
 * @param column - 1-based column number
 * @returns OSC 8 hyperlinked location string
 */
function buildSourceLink(
  displayPath: string,
  absolutePath: string,
  line: number,
  column: number,
): string {
  const location = `${displayPath}:${line}:${column}`;
  const scheme = detectEditorScheme();
  if (scheme === "vscode") {
    return osc8Link(`vscode://file${absolutePath}:${line}:${column}`, location);
  }
  return osc8Link(`file://${absolutePath}`, location);
}

const SNIPPET_CONTEXT_LINES = 2;

/**
 * Build a code snippet around a target line from source content.
 * Shows SNIPPET_CONTEXT_LINES above and below with line numbers.
 * The target line is marked with `>` and highlighted.
 * @param content - Full source file content
 * @param targetLine - 1-based line number to highlight
 * @returns Formatted snippet string
 */
function buildCodeSnippet(content: string, targetLine: number): string {
  const lines = content.split("\n");
  const start = Math.max(0, targetLine - 1 - SNIPPET_CONTEXT_LINES);
  const end = Math.min(lines.length, targetLine + SNIPPET_CONTEXT_LINES);

  const gutterWidth = String(end).length;
  const snippetLines: string[] = [];

  for (let i = start; i < end; i++) {
    const lineNum = i + 1;
    const gutter = String(lineNum).padStart(gutterWidth);
    const lineContent = lines[i];

    if (lineNum === targetLine) {
      snippetLines.push(`  ${styles.error(">")} ${styles.error(`${gutter} | ${lineContent}`)}`);
    } else {
      snippetLines.push(`    ${styles.dim(`${gutter} | ${lineContent}`)}`);
    }
  }

  return snippetLines.join("\n");
}

/**
 * Read a source file under `node_modules`, for a frame whose sourcemap does not embed its
 * text.
 *
 * Only a path inside `node_modules` is read: the map can come from a downloaded script, so an
 * arbitrary path in it must not be opened.
 * @param absolutePath - Absolute path the frame's source resolves to
 * @returns The file content, or undefined when the path is outside `node_modules` or cannot be read
 */
function readInstalledSource(absolutePath: string): string | undefined {
  try {
    const realPath = fs.realpathSync(absolutePath);
    if (!isDependencySource(realPath)) return undefined;
    return fs.readFileSync(realPath, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * Format mapped stack frames into a human-readable error display.
 * Includes file paths (clickable in terminals), code snippets, and
 * falls back to raw frame info for unmapped frames.
 * @param errorMessage - Cleaned error message
 * @param frames - Mapped stack frames
 * @param traceMap - TraceMap for retrieving source content (may be null)
 * @param bundleDir - Absolute path to bundle output directory for resolving source paths
 * @returns Formatted error string for display
 */
export function formatMappedError(
  errorMessage: string,
  frames: MappedStackFrame[],
  traceMap: TraceMap | null,
  bundleDir?: string,
): string {
  const parts: string[] = [`  ${styles.error(errorMessage)}`];

  for (const frame of frames) {
    if (frame.mapped) {
      const { source, line, column, name } = frame.mapped;
      const absolutePath = bundleDir ? path.resolve(bundleDir, source) : path.resolve(source);
      const rel = path.relative(process.cwd(), absolutePath);
      // Only paths escaping cwd (starting with `..`) are shown as-is; all
      // other relative paths get an explicit `./` prefix so dotfiles like
      // `.tailor/...` are not mistaken for relative-path markers.
      const displaySource = rel.startsWith("..") ? rel : `./${rel}`;
      const fnName = name ?? frame.original.functionName;
      const link = buildSourceLink(displaySource, absolutePath, line, column);
      parts.push(`\n  at ${fnName} (${link})`);

      if (traceMap) {
        const sourceIndex = traceMap.sources.indexOf(source);
        const content = sourceIndex === -1 ? undefined : traceMap.sourcesContent?.[sourceIndex];
        const snippetSource = content || readInstalledSource(absolutePath);
        if (snippetSource) {
          parts.push(buildCodeSnippet(snippetSource, line));
        }
      }
    } else {
      const file = frame.original.file.replace(/^file:\/\/\//, "");
      const location = `${file}:${frame.original.line}:${frame.original.column}`;
      parts.push(`\n  ${styles.dim(`at ${frame.original.functionName} (${location})`)}`);
    }
  }

  return parts.join("\n");
}

/**
 * Format an error string with sourcemap-based source locations.
 * This is the main entry point for function run error display.
 *
 * The platform runtime applies inline sourcemaps automatically, so V8
 * stack frames already contain original source files and positions. This
 * function formats them with file paths, line numbers, and code snippets.
 *
 * Returns null when there is no inline sourcemap or stack trace, when the
 * sourcemap names the file of no frame, or on a processing error.
 * @param error - Raw error string from script execution (may contain V8 stack trace)
 * @param bundledCode - Bundled JavaScript code (may contain inline sourcemap)
 * @param bundleDir - Absolute path to the bundle output directory (sourcemap paths are relative to this)
 * @returns Formatted error string, or null to fall back to default display
 */
export function formatErrorWithSourcemap(
  error: string,
  bundledCode: string,
  bundleDir: string,
): string | null {
  try {
    const { errorMessage, frames } = parseStackTrace(error);
    if (frames.length === 0) return null;

    const traceMap = extractInlineSourcemap(bundledCode);
    if (!traceMap) return null;

    if (!frames.some((frame) => sourcesNamedBy(frame, traceMap).length > 0)) return null;

    return formatMappedError(errorMessage, mapStackFrames(frames, traceMap), traceMap, bundleDir);
  } catch {
    return null;
  }
}
