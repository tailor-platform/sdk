import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const flagged = [
  "AbortSignal.timeout(budget);",
  "AbortSignal.timeout(deadline - Date.now());",
  "AbortSignal.timeout(Math.max(1, deadline - Date.now()));",
  "globalThis.AbortSignal.timeout(budget);",
  'AbortSignal["timeout"](budget);',
  "AbortSignal?.timeout(budget);",
  "(AbortSignal as typeof globalThis.AbortSignal).timeout(budget);",
  "AbortSignal.any([AbortSignal.timeout(budget)]);",
  "AbortSignal.timeout(IMPORTED_TIMEOUT_MS);",
  "AbortSignal.timeout(LET_TIMEOUT_MS);",
  "AbortSignal.timeout(COMPUTED_TIMEOUT_MS);",
  "AbortSignal.timeout(options.timeoutMs);",
  "AbortSignal.timeout();",
  "export const bounded = (ms: number) => AbortSignal.timeout(ms);",
];

const clean = [
  "AbortSignal.timeout(5000);",
  "AbortSignal.timeout(SEND_TIMEOUT_MS);",
  "other.timeout(budget);",
  "factory().timeout(budget);",
  "globalThis.other.timeout(budget);",
  "other.AbortSignal.timeout(budget);",
  "report(budget);",
  "AbortSignal.abort();",
  'import { IMPORTED_TIMEOUT_MS } from "./constants";',
  "const SEND_TIMEOUT_MS = 5000;",
  "let LET_TIMEOUT_MS = 5000;",
  "const COMPUTED_TIMEOUT_MS = 5 * 1000;",
  "declare const budget: number;",
  "declare const deadline: number;",
  "declare const options: { timeoutMs: number };",
  "declare const other: { timeout(ms: number): void; AbortSignal: { timeout(ms: number): void } };",
  "declare function factory(): { timeout(ms: number): void };",
  "declare function report(ms: number): void;",
  "LET_TIMEOUT_MS = 1;",
];

const fixture = [...flagged, ...clean, ""].join("\n");

function lint(level: "error" | "off") {
  return lintWithLocalRule({
    rule: "no-computed-abort-timeout",
    level,
    fileName: "src/cli/commands/command.ts",
    source: fixture,
  });
}

describe("local/no-computed-abort-timeout", () => {
  test("flags each AbortSignal.timeout whose delay is not a constant", () => {
    expect(lint("error")).toEqual(
      flagged.map((_, index) => ({ rule: "local(no-computed-abort-timeout)", line: index + 1 })),
    );
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
