import {
  type AstFunctionExpression,
  type AstNode,
  type AstProperty,
  isFunctionExpression,
  unwrapExpression,
} from "./ast.js";
import { findVariable, resolveValue } from "./sdk-bindings.js";
import type { Rule } from "eslint";

export type AstFunction = AstFunctionExpression | Extract<AstNode, { type: "FunctionDeclaration" }>;

/** The function a resolver's `body` property names, inline or declared in the same file. */
export function bodyFunction(context: Rule.RuleContext, property: AstProperty): AstFunction | null {
  if (property.kind !== "init") return null;
  const value = resolveValue(context, property.value);
  if (isFunctionExpression(value)) return value;
  if (value?.type !== "Identifier") return null;
  const variable = findVariable(context.sourceCode, value);
  const [definition] = variable?.defs ?? [];
  if (variable?.defs.length !== 1 || variable.references.some((reference) => reference.isWrite())) {
    return null;
  }
  return definition?.type === "FunctionName" ? (definition.node as AstFunction) : null;
}

/** The resolver input's fields that no later spread can replace. */
export function inputFields(context: Rule.RuleContext, input: AstProperty | null): AstProperty[] {
  const value = unwrapExpression(resolveValue(context, input?.value));
  if (value?.type !== "ObjectExpression") return [];
  const lastSpread = value.properties.findLastIndex(
    (property) => property.type === "SpreadElement",
  );
  return value.properties
    .slice(lastSpread + 1)
    .filter((property): property is AstProperty => property.type === "Property");
}
