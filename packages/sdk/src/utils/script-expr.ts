import { parseSync } from "oxc-parser";

/** Characters the platform accepts in one script expression. */
export const MAX_SCRIPT_LENGTH = 10_000;

const MAX_GENERATED_CODE_LENGTH = 2_000;

function formatGeneratedCode(expr: string): string {
  if (expr.length <= MAX_GENERATED_CODE_LENGTH) {
    return `Generated code:\n${expr}`;
  }
  return (
    `Generated code (truncated to ${MAX_GENERATED_CODE_LENGTH} of ${expr.length} characters):\n` +
    `${expr.slice(0, MAX_GENERATED_CODE_LENGTH)}\n...`
  );
}

/**
 * Assert that a generated script expression is syntactically valid JavaScript.
 * Invalid generated code would otherwise surface much later as a confusing
 * bundler or platform-side syntax error, far from the definition that caused it.
 * @param expr - Generated JavaScript expression
 * @param context - What generated the expression, used to label the error
 * @returns The expression unchanged when it parses successfully
 */
export function assertParsableExpression(expr: string, context: string): string {
  const { errors } = parseSync("generated-expr.js", `(${expr}\n);`);
  if (errors.length === 0) {
    return expr;
  }
  const details = errors.map((error) => `  - ${error.message}`).join("\n");
  throw new Error(
    `Generated ${context} script is not valid JavaScript.\n` +
      `Parse errors:\n${details}\n` +
      formatGeneratedCode(expr),
  );
}

/**
 * Count the characters of a script expression as the platform does, by code point.
 * @param expr - Script expression
 * @returns Its length to compare with {@link MAX_SCRIPT_LENGTH}
 */
export function scriptLength(expr: string): number {
  return Array.from(expr).length;
}

function isLiteralNode(
  value: unknown,
): value is { type: "Literal"; raw?: string; value?: unknown } {
  return (
    typeof value === "object" && value !== null && (value as { type?: unknown }).type === "Literal"
  );
}

/**
 * Serialize a syntax tree without what depends on the printer: positions and the spelling of literals.
 * @param node - Syntax tree parsed with `preserveParens: false`
 * @returns A string equal for two trees with the same syntax
 */
export function syntaxKey(node: unknown): string {
  // Template element raw text stays; ordinary literal spelling (`raw`) is printer-dependent.
  return JSON.stringify(node, (key, value: unknown) => {
    if (key === "start" || key === "end") return undefined;
    if (typeof value === "bigint") return value.toString();
    if (isLiteralNode(value)) {
      const { raw: _raw, ...rest } = value;
      // JSON.stringify turns Infinity into null, which would equal a `null` literal.
      const nonFinite = typeof rest.value === "number" && !Number.isFinite(rest.value);
      return nonFinite ? { ...rest, value: { nonFinite: String(rest.value) } } : rest;
    }
    return value;
  });
}

/**
 * Compare snapshot expressions across TypeScript printers without rewriting stored scripts.
 * @param before - Expression recorded in a migration
 * @param after - Expression produced by the current loader
 * @returns Whether the scripts are identical or parse to the same syntax tree
 */
export function sameScriptExpression(
  before: string | undefined,
  after: string | undefined,
): boolean {
  if (before === after) return true;
  if (!before || !after) return false;

  function syntax(expr: string): string | undefined {
    const { program, errors } = parseSync("snapshot-expr.js", `(${expr}\n);`, {
      preserveParens: false,
    });
    return errors.length ? undefined : syntaxKey(program);
  }

  const previous = syntax(before);
  return previous !== undefined && previous === syntax(after);
}
