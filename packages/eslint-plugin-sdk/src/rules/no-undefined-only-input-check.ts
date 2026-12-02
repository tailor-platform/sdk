import {
  type AstCallExpression,
  type AstIdentifier,
  type AstNode,
  literalProperties,
  literalProperty,
  memberName,
  namedProperty,
  outermostWrapper,
  parentOf,
  propertyName,
  staticBoolean,
  unwrapExpression,
} from "../lib/ast.js";
import { type AstFunction, bodyFunction, inputFields } from "../lib/resolver.js";
import {
  configureImportTracker,
  findVariable,
  type ImportTracker,
  resolveValue,
  sdkChainRoot,
} from "../lib/sdk-bindings.js";
import type { Rule } from "eslint";

type AstBinaryExpression = Extract<AstNode, { type: "BinaryExpression" }>;

function isOptionalField(
  context: Rule.RuleContext,
  imports: ImportTracker,
  node: AstNode,
): boolean {
  const root = sdkChainRoot(context, imports, node);
  return (
    root?.call.arguments.some((argument) => {
      const optional = literalProperty(resolveValue(context, argument), "optional");
      return staticBoolean(resolveValue(context, optional?.value)) === true;
    }) ?? false
  );
}

function optionalInputs(
  context: Rule.RuleContext,
  imports: ImportTracker,
  call: AstCallExpression,
): { body: AstFunction; fields: Set<string> } | null {
  const config = literalProperties(resolveValue(context, call.arguments[0]));
  const bodyProperty = namedProperty(config, "body");
  const body = bodyProperty === null ? null : bodyFunction(context, bodyProperty);
  if (body === null) return null;
  const fields = inputFields(context, namedProperty(config, "input")).flatMap((field) => {
    const name = propertyName(field);
    return name !== null && isOptionalField(context, imports, field.value) ? [name] : [];
  });
  return { body, fields: new Set(fields) };
}

/** The keys that lead from a destructured value to the binding `name`; null when none does. */
function patternPath(pattern: AstNode, name: string): string[] | null {
  if (pattern.type === "Identifier") return pattern.name === name ? [] : null;
  if (pattern.type !== "ObjectPattern") return null;
  for (const property of pattern.properties) {
    if (property.type === "RestElement") return patternPath(property.argument, name);
    const key = propertyName(property);
    const path = key === null ? null : patternPath(property.value, name);
    if (key !== null && path !== null) return [key, ...path];
  }
  return null;
}

interface ParameterPath {
  fn: AstNode;
  path: string[];
}

/** The path from a function's first parameter that an expression reads; null when it reads another value. */
function parameterPath(
  context: Rule.RuleContext,
  node: AstNode | null | undefined,
  seen = new Set<unknown>(),
): ParameterPath | null {
  const value = unwrapExpression(node);
  if (value?.type === "Identifier") return bindingPath(context, value, seen);
  if (value?.type !== "MemberExpression" && value?.type !== "OptionalMemberExpression") return null;
  const name = memberName(value);
  const object = parameterPath(context, value.object, seen);
  return name === null || object === null ? null : { fn: object.fn, path: [...object.path, name] };
}

function bindingPath(
  context: Rule.RuleContext,
  node: AstIdentifier,
  seen: Set<unknown>,
): ParameterPath | null {
  const variable = findVariable(context.sourceCode, node);
  const [definition] = variable?.defs ?? [];
  if (
    definition === undefined ||
    seen.has(variable) ||
    variable?.references.some((reference) => reference.isWrite() && !reference.init)
  ) {
    return null;
  }
  seen.add(variable);
  if (definition.type === "Parameter") {
    const fn = definition.node as AstFunction;
    const [parameter] = fn.params;
    const path = parameter === undefined ? null : patternPath(parameter, node.name);
    return path === null ? null : { fn, path };
  }
  if (definition.type !== "Variable") return null;
  const path = patternPath(definition.node.id, node.name);
  const source = path === null ? null : parameterPath(context, definition.node.init, seen);
  return path === null || source === null
    ? null
    : { fn: source.fn, path: [...source.path, ...path] };
}

function isUndefined(node: AstNode): boolean {
  return node.type === "Identifier" && node.name === "undefined";
}

function isNull(node: AstNode): boolean {
  return node.type === "Literal" && node.value === null;
}

function otherOperand(
  comparison: AstBinaryExpression,
  matches: (node: AstNode) => boolean,
): AstNode | null {
  if (matches(comparison.right)) return comparison.left;
  return matches(comparison.left) ? comparison.right : null;
}

/**
 * The innermost statement or function that contains a node, and the tests of the branches of the
 * same function that lead to it.
 */
function guards(node: AstNode): AstNode[] {
  const tests: AstNode[] = [];
  let statement: AstNode | null = null;
  for (let current = parentOf(node); current !== null; current = parentOf(current)) {
    if (/(Statement|Declaration|FunctionExpression)$/.test(current.type)) statement ??= current;
    if (current.type === "IfStatement" || current.type === "ConditionalExpression") {
      tests.push(current.test);
    }
    if (/Function/.test(current.type)) break;
  }
  return statement === null ? tests : [statement, ...tests];
}

function isInside(node: AstNode, ancestor: AstNode): boolean {
  for (let current: AstNode | null = node; current !== null; current = parentOf(current)) {
    if (current === ancestor) return true;
  }
  return false;
}

function isTruthinessTest(node: AstNode): boolean {
  const target = outermostWrapper(node);
  const parent = parentOf(target);
  switch (parent?.type) {
    case "ConditionalExpression":
    case "IfStatement":
      return parent.test === target;
    case "LogicalExpression":
      return parent.operator !== "??";
    case "UnaryExpression":
      return parent.operator === "!";
    default:
      return false;
  }
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow comparing an optional resolver input with `undefined` but not `null`.",
    },
    messages: {
      undefinedOnly:
        "`{{field}}` is `null`, not `undefined`, when the client leaves a variable for it unset, so this check treats it as sent. Compare with `null` as well, for example `!= null`.",
    },
    schema: [],
  },
  create(context) {
    const imports = configureImportTracker(context);
    const calls: AstCallExpression[] = [];
    const comparisons: { node: AstBinaryExpression; operand: AstNode }[] = [];
    const nullTests: AstNode[] = [];
    const collectTruthiness = (node: AstNode) => {
      if (isTruthinessTest(node)) nullTests.push(node);
    };

    return {
      ImportDeclaration: (node) => imports.track(node),
      CallExpression: (node) => calls.push(node),
      Identifier: collectTruthiness,
      MemberExpression: collectTruthiness,
      BinaryExpression(node) {
        if (!/^[!=]==?$/.test(node.operator)) return;
        const nullOperand = otherOperand(node, isNull);
        if (nullOperand !== null) nullTests.push(nullOperand);
        const operand = otherOperand(node, isUndefined);
        if (operand === null) return;
        if (node.operator.length === 3) comparisons.push({ node, operand });
        else nullTests.push(operand);
      },
      "Program:exit"() {
        const resolvers = new Map<AstNode, Set<string>>();
        for (const call of calls) {
          if (imports.callName(call) !== "createResolver") continue;
          const resolver = optionalInputs(context, imports, call);
          if (resolver !== null) resolvers.set(resolver.body, resolver.fields);
        }
        if (resolvers.size === 0) return;
        const inputField = (node: AstNode): { fn: AstNode; field: string } | null => {
          const read = parameterPath(context, node);
          const [root, field, ...nested] = read?.path ?? [];
          if (read === null || root !== "input" || field === undefined || nested.length > 0) {
            return null;
          }
          return resolvers.get(read.fn)?.has(field) ? { fn: read.fn, field } : null;
        };

        for (const { node, operand } of comparisons) {
          const input = inputField(operand);
          if (input === null) continue;
          const regions = guards(node);
          const testsNull = nullTests.some((test) => {
            if (!regions.some((region) => isInside(test, region))) return false;
            const tested = inputField(test);
            return tested?.fn === input.fn && tested.field === input.field;
          });
          if (testsNull) continue;
          context.report({ node, messageId: "undefinedOnly", data: { field: input.field } });
        }
      },
    };
  },
} satisfies Rule.RuleModule;

export default rule;
