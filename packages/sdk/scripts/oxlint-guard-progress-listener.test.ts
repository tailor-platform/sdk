import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const fixture = [
  'import { guardProgressListener } from "#/cli/ui/progress-listener";',
  "type Options = { onProgress?: (event: string) => void; onEvent?: (event: string) => void };",
  "export function memberCall(options: Options): void {",
  '  options.onProgress?.("a");',
  '  options.onEvent!("b");',
  "}",
  "export function parameter(onProgress: (event: string) => void): void {",
  '  onProgress("c");',
  "}",
  "export function reassignable(options: Options): void {",
  "  let onProgress = guardProgressListener(options.onProgress);",
  '  onProgress("d");',
  "}",
  "export function guarded(options: Options): void {",
  "  const onProgress = guardProgressListener(options.onProgress);",
  "  const onEvent = guardProgressListener(options.onEvent);",
  '  onProgress("e");',
  '  onEvent("f");',
  '  const later = () => onProgress("g");',
  "  later();",
  "  function shadowed(onProgress: (event: string) => void): void {",
  '    onProgress("h");',
  "  }",
  "  shadowed(onProgress);",
  "}",
  "",
].join("\n");

const localGuard = [
  "function guardProgressListener<E>(listener: ((event: E) => void) | undefined) {",
  "  return (event: E) => listener?.(event);",
  "}",
  "export function lookalike(listener: (event: string) => void): void {",
  "  const onProgress = guardProgressListener(listener);",
  '  onProgress("i");',
  "}",
  "",
].join("\n");

function lint(source: string, level: "error" | "off") {
  return lintWithLocalRule({
    rule: "guard-progress-listener",
    level,
    fileName: "command.ts",
    source,
  });
}

describe("local/guard-progress-listener", () => {
  test("flags each call of a listener not bound to guardProgressListener() in scope", () => {
    expect(lint(fixture, "error")).toEqual([
      { rule: "local(guard-progress-listener)", line: 4 },
      { rule: "local(guard-progress-listener)", line: 5 },
      { rule: "local(guard-progress-listener)", line: 8 },
      { rule: "local(guard-progress-listener)", line: 12 },
      { rule: "local(guard-progress-listener)", line: 22 },
    ]);
  });

  test.each([
    { guard: "a local function of that name", source: localGuard, line: 6 },
    ...[
      'import { other as guardProgressListener } from "#/cli/ui/progress-listener";',
      'import { guardProgressListener } from "./my-progress-listener";',
      'import { guardProgressListener } from "./progress-listener";',
    ].map((importLine) => ({
      guard: importLine,
      source: [
        importLine,
        "export function guardedElsewhere(listener: (event: string) => void): void {",
        "  const onProgress = guardProgressListener(listener);",
        '  onProgress("j");',
        "}",
        "",
      ].join("\n"),
      line: 4,
    })),
    {
      guard: "the guard itself, not called",
      source: [
        'import { guardProgressListener } from "#/cli/ui/progress-listener";',
        "export function uncalled(): void {",
        "  const onProgress = guardProgressListener;",
        '  onProgress(() => {})("k");',
        "}",
        "",
      ].join("\n"),
      line: 4,
    },
  ])("flags a listener bound by $guard", ({ source, line }) => {
    expect(lint(source, "error")).toEqual([{ rule: "local(guard-progress-listener)", line }]);
  });

  test("reports nothing when disabled, so the fixtures themselves are clean", () => {
    expect(lint(fixture, "off")).toEqual([]);
    expect(lint(localGuard, "off")).toEqual([]);
  });
});
