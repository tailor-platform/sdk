import { describe, expect, test } from "vitest";
import { assertParsableExpression, sameScriptExpression } from "./script-expr";

describe("assertParsableExpression", () => {
  test("returns the expression when it parses", () => {
    const expr = `((v) => v.length > 0)({ value: _value })`;

    expect(assertParsableExpression(expr, "hooks")).toBe(expr);
  });

  test("accepts expressions ending with a line comment", () => {
    const expr = `(() => 1)() // generated`;

    expect(assertParsableExpression(expr, "hooks")).toBe(expr);
  });

  test("throws with context and parse errors for invalid expressions", () => {
    const expr = `(create() { return 1; })({ value: _value })`;

    expect(() => assertParsableExpression(expr, "hooks in /path/to/type.ts")).toThrow(
      /Generated hooks in \/path\/to\/type\.ts script is not valid JavaScript/,
    );
    expect(() => assertParsableExpression(expr, "hooks")).toThrow(/Parse errors:/);
  });

  test("rejects statement sequences that are not a single expression", () => {
    expect(() => assertParsableExpression("a; b", "validate")).toThrow(/not valid JavaScript/);
  });

  test("truncates long generated code in parse errors", () => {
    const longSegment = "x".repeat(5_000);
    const expr = `${longSegment}(`;

    expect(() => assertParsableExpression(expr, "hooks")).toThrow(/Generated code \(truncated/);
    expect(() => assertParsableExpression(expr, "hooks")).not.toThrow(longSegment);
  });
});

describe("sameScriptExpression", () => {
  test("treats redundant parentheses as the same expression", () => {
    expect(sameScriptExpression("v => (v.length > 5)", "v => v.length > 5")).toBe(true);
  });

  test("treats different spellings of the same number as the same expression", () => {
    expect(sameScriptExpression("999999999999", "0xe8d4a50fff")).toBe(true);
  });

  test("treats different quoting of the same string as the same expression", () => {
    expect(sameScriptExpression(`'a'`, `"a"`)).toBe(true);
  });

  test("distinguishes different numbers", () => {
    expect(sameScriptExpression("1", "2")).toBe(false);
  });

  test("distinguishes null from a non-finite number", () => {
    expect(sameScriptExpression("null", "Infinity")).toBe(false);
    expect(sameScriptExpression("null", "1e999")).toBe(false);
  });

  test("distinguishes a non-finite number from a string with the same text", () => {
    expect(sameScriptExpression("v => v === 1e999", `v => v === "Infinity"`)).toBe(false);
    expect(sameScriptExpression("v => v === -1e999", `v => v === "-Infinity"`)).toBe(false);
  });

  test("keeps whitespace inside template literals significant", () => {
    expect(sameScriptExpression("`a  b`", "`a b`")).toBe(false);
  });

  test("distinguishes different operators", () => {
    expect(sameScriptExpression("v => v > 5", "v => v < 5")).toBe(false);
  });
});
