import { originalPositionFor } from "@jridgewell/trace-mapping";
import { findUpSync } from "find-up-simple";
import * as path from "pathe";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { safeRealpath } from "#/cli/services/workflow/start-context";

export interface Origin {
  /** Absolute real path of the original source file. */
  file: string;
  line: number;
  /** Whether the file is the project's own code: outside `node_modules` and outside the SDK package. */
  project: boolean;
}

function lineStartsOf(code: string): number[] {
  const starts = [0];
  for (let i = code.indexOf("\n"); i !== -1; i = code.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineIndexOf(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function packageRootOf(dir: string): string | undefined {
  const packageJson = findUpSync("package.json", { cwd: dir });
  return packageJson === undefined ? undefined : path.dirname(packageJson);
}

const sdkRoot = packageRootOf(path.normalize(safeRealpath(import.meta.dirname)));

function isProjectFile(file: string): boolean {
  if (file.split("/").includes("node_modules")) return false;
  return sdkRoot === undefined || packageRootOf(path.dirname(file)) !== sdkRoot;
}

/**
 * Create a lookup from string offsets in bundled code to their original source location,
 * read from the inline sourcemap at the end of the code.
 * Relative sources resolve against `<cwd>/dist`, the directory the function bundler maps them from,
 * and are judged by their real path, so workspace packages linked into `node_modules` count as project code.
 * Files of the package whose nearest `package.json` is the SDK's never count.
 * @param code - Bundled code, possibly ending with an inline sourcemap
 * @returns Lookup returning the origin of an offset, or `undefined` when it cannot be mapped
 */
export function createOriginLookup(code: string): (offset: number) => Origin | undefined {
  const map = extractInlineSourcemap(code);
  if (map === null) return () => undefined;

  const lineStarts = lineStartsOf(code);
  const sourcesDir = path.join(process.cwd(), "dist");

  return (offset) => {
    const lineIndex = lineIndexOf(lineStarts, offset);
    const column = offset - (lineStarts[lineIndex] ?? 0);
    const { source, line } = originalPositionFor(map, { line: lineIndex + 1, column });
    if (source === null) return undefined;
    const file = path.normalize(safeRealpath(path.resolve(sourcesDir, source)));
    return { file, line, project: isProjectFile(file) };
  };
}
