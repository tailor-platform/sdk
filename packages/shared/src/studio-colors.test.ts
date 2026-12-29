import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";

// Every color of Studio and its tabs lives in studio-theme.ts, so the look can change in one file.
const packagesDir = resolve(import.meta.dirname, "../..");
const uiDirs = [
  "sdk-plugin-studio/client",
  "sdk-plugin-function-ui/client",
  "sdk-plugin-function-ui/src",
  "sdk-plugin-workflow-ui/client",
  "sdk-plugin-workflow-ui/src",
  "sdk-plugin-seed/client",
  "sdk-plugin-architecture/viewer",
  "sdk-plugin-architecture/src",
  "sdk-plugin-tailordb-erd/src",
];
const colorLiteral =
  /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/gi;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__fixtures__" ? [] : sourceFiles(path);
    return /\.(css|[cm]?[jt]sx?)$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)
      ? [path]
      : [];
  });
}

function findColorLiterals(source: string): string[] {
  return [...source.matchAll(colorLiteral)].map((match) => match[0]);
}

describe("Studio colors", () => {
  test("finds hex and functional colors", () => {
    expect(
      findColorLiterals("a { color: #fff; fill: #535AE8; box-shadow: 0 1px rgb(0 0 0 / 0.1) }"),
    ).toEqual(["#fff", "#535AE8", "rgb("]);
    expect(findColorLiterals("a { color: var(--primary); }")).toEqual([]);
  });

  test("the UI of Studio and its tabs takes every color from the Studio theme", () => {
    const found = uiDirs.flatMap((dir) =>
      sourceFiles(join(packagesDir, dir)).flatMap((file) =>
        findColorLiterals(readFileSync(file, "utf8")).map(
          (color) => `${relative(packagesDir, file)}: ${color}`,
        ),
      ),
    );
    expect(found).toEqual([]);
  });
});
