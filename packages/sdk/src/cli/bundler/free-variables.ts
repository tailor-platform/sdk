import { parseSync } from "oxc-parser";
import { internalError } from "#/cli/errors/errors";
import { ES_BUILTINS } from "#/utils/es-builtins";
import type { BindingPattern, Node, ParamPattern } from "@oxc-project/types";

/** Fields that contain TypeScript type annotations (not runtime references). */
export const TS_TYPE_FIELDS = new Set([
  "typeAnnotation",
  "typeParameters",
  "returnType",
  "superTypeArguments",
  "typeArguments",
]);

/**
 * Recursively extract binding names from a destructuring pattern node.
 * @param pattern - The binding pattern AST node.
 * @param bindings - Set to collect binding names into.
 */
function collectBindingsFromPattern(pattern: BindingPattern, bindings: Set<string>): void {
  switch (pattern.type) {
    case "Identifier":
      bindings.add(pattern.name);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "RestElement") {
          collectBindingsFromPattern(prop.argument, bindings);
        } else {
          collectBindingsFromPattern(prop.value, bindings);
        }
      }
      break;
    case "ArrayPattern":
      for (const elem of pattern.elements) {
        if (elem) {
          if (elem.type === "RestElement") {
            collectBindingsFromPattern(elem.argument, bindings);
          } else {
            collectBindingsFromPattern(elem, bindings);
          }
        }
      }
      break;
    case "AssignmentPattern":
      collectBindingsFromPattern(pattern.left, bindings);
      break;
  }
}

function isBindingPattern(param: ParamPattern): param is BindingPattern {
  return param.type !== "TSParameterProperty";
}

/**
 * A function-scope boundary (function declaration/expression, arrow
 * function, or the module root). Declarations resolve within the scope they
 * are collected into; references are checked against this chain at the end,
 * once every scope's bindings have been fully collected. Block-level
 * scoping (`let`/`const`/`catch` shadowing within an `if`/`for`/`{}`) is not
 * modeled — such bindings are attached to their nearest enclosing function
 * scope, which is safe for detecting a forbidden global reachable from
 * outside the block but does not detect one shadowed only within it.
 */
interface Scope {
  bindings: Set<string>;
  parent: Scope | null;
}

function isBoundInScope(scope: Scope, name: string): boolean {
  for (let s: Scope | null = scope; s; s = s.parent) {
    if (s.bindings.has(name)) return true;
  }
  return false;
}

/**
 * Read the static string value of a string literal or a template literal with
 * no interpolated expressions (e.g. `` `object` ``, which minifiers use in
 * place of `"object"` — both are the same string at runtime).
 * @param node - Candidate literal AST node.
 * @returns The literal's string value, or undefined if `node` isn't one.
 */
function staticStringValue(node: Node): string | undefined {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

function compareStrings(operator: string, a: string, b: string): boolean | undefined {
  switch (operator) {
    case "===":
    case "==":
      return a === b;
    case "!==":
    case "!=":
      return a !== b;
    case "<":
      return a < b;
    case ">":
      return a > b;
    default:
      return undefined;
  }
}

/**
 * If `expr` compares `typeof x` against a static string, return `x`'s name
 * and the comparison's result while `x` is undeclared (`typeof x` is
 * `"undefined"`). A comparison that is true while `x` is undeclared, such as
 * `typeof x === "undefined"`, is false whenever `x` cannot be read safely, so
 * the alternate branch of `typeof x === "undefined" ? fallback : x` never
 * reads an undeclared `x`.
 * @param expr - Candidate comparison AST node.
 * @returns The compared identifier's name and the comparison's result while it is undeclared, or undefined if `expr` isn't such a comparison.
 */
function typeofComparison(expr: Node): { name: string; isTrueWhenUndeclared: boolean } | undefined {
  if (expr.type !== "BinaryExpression") return undefined;
  const { left, right, operator } = expr;
  const [typeofSide, literalSide] =
    left.type === "UnaryExpression" &&
    left.operator === "typeof" &&
    left.argument.type === "Identifier"
      ? [left, right]
      : right.type === "UnaryExpression" &&
          right.operator === "typeof" &&
          right.argument.type === "Identifier"
        ? [right, left]
        : [undefined, undefined];
  if (!typeofSide) return undefined;
  const literalValue = staticStringValue(literalSide);
  if (literalValue === undefined) return undefined;
  const isTrueWhenUndeclared =
    typeofSide === left
      ? compareStrings(operator, "undefined", literalValue)
      : compareStrings(operator, literalValue, "undefined");
  if (isTrueWhenUndeclared === undefined) return undefined;
  return { name: (typeofSide.argument as { name: string }).name, isTrueWhenUndeclared };
}

interface TypeofGuards {
  falseWhenUndeclared: string[];
  trueWhenUndeclared: string[];
}

const NO_TYPEOF_GUARDS: TypeofGuards = { falseWhenUndeclared: [], trueWhenUndeclared: [] };
const NO_GUARDED_NAMES: ReadonlySet<string> = new Set();

/**
 * Collect the identifiers whose being undeclared fixes the result of `test`.
 * `typeof` never throws on an undeclared identifier, so code that only runs
 * while `typeof x !== "undefined"` (or `typeof x === "<anything but
 * undefined>"`) holds cannot actually reference `x` when it is undeclared —
 * this is the cross-environment global-detection idiom used by es-toolkit,
 * lodash, core-js, etc. The opposite direction — `typeof x === "undefined"` or
 * `typeof x !== "<anything but undefined>"` — is true precisely when `x` is NOT
 * safely usable (or says nothing about it), so only code that runs while it is
 * false is guarded. Minifiers rewrite these comparisons to loose equality
 * (`==`/`!=`) and to `typeof x < "u"` (`"undefined"` is the only `typeof`
 * result not ordered before `"u"`), which are evaluated the same way. An `&&`
 * is false whenever any operand is, and an `||` is true whenever any operand
 * is.
 * @param test - Condition AST node.
 * @returns Identifiers whose being undeclared makes `test` false, and those whose being undeclared makes it true.
 */
function typeofGuards(test: Node): TypeofGuards {
  if (test.type === "ParenthesizedExpression") return typeofGuards(test.expression);
  if (test.type === "LogicalExpression") {
    const left = typeofGuards(test.left);
    const right = typeofGuards(test.right);
    switch (test.operator) {
      case "&&":
        return {
          falseWhenUndeclared: [...left.falseWhenUndeclared, ...right.falseWhenUndeclared],
          trueWhenUndeclared: [],
        };
      case "||":
        return {
          falseWhenUndeclared: [],
          trueWhenUndeclared: [...left.trueWhenUndeclared, ...right.trueWhenUndeclared],
        };
      default:
        return NO_TYPEOF_GUARDS;
    }
  }
  const comparison = typeofComparison(test);
  if (!comparison) return NO_TYPEOF_GUARDS;
  return comparison.isTrueWhenUndeclared
    ? { falseWhenUndeclared: [], trueWhenUndeclared: [comparison.name] }
    : { falseWhenUndeclared: [comparison.name], trueWhenUndeclared: [] };
}

/**
 * Check whether control never reaches the statement after `statement`, as in
 * the consequent of `if (typeof x === "undefined") return;`.
 * @param statement - Statement AST node.
 * @returns Whether `statement` always returns, throws, breaks, or continues.
 */
function alwaysExits(statement: Node): boolean {
  switch (statement.type) {
    case "ReturnStatement":
    case "ThrowStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return true;
    case "BlockStatement": {
      const last = statement.body.at(-1);
      return last !== undefined && alwaysExits(last);
    }
    default:
      return false;
  }
}

interface FindUndefinedReferencesOptions {
  /** Include references protected by typeof checks, even though they cannot throw. */
  includeGuardedReferences?: boolean | undefined;
  /** Names to leave out in place of `ES_BUILTINS`. */
  builtins?: ReadonlySet<string> | undefined;
}

/**
 * Parse a code string with oxc-parser and return identifiers that are referenced
 * but never bound anywhere in the snippet (free variables), excluding ES builtins.
 * @param code - Valid JavaScript code to analyze.
 * @param options - Whether guarded references should also be returned, and which builtins to exclude.
 * @returns Set of undefined variable names.
 */
export function findUndefinedReferences(
  code: string,
  options?: FindUndefinedReferencesOptions,
): Set<string> {
  const { program, errors } = parseSync("_.js", code);
  if (errors.length > 0) {
    const details = errors.map((error) => `  - ${error.message}`).join("\n");
    throw internalError(
      `Failed to parse code for free-variable analysis.\nParse errors:\n${details}`,
    );
  }
  const references: { name: string; scope: Scope }[] = [];
  const rootScope: Scope = { bindings: new Set(), parent: null };
  let currentScope: Scope = rootScope;
  let guardedNames = NO_GUARDED_NAMES;

  const guardsOf = (test: Node): TypeofGuards =>
    options?.includeGuardedReferences ? NO_TYPEOF_GUARDS : typeofGuards(test);

  const walkWithGuardedNames = (node: Node | null | undefined, names: ReadonlySet<string>) => {
    const outerGuardedNames = guardedNames;
    guardedNames = names;
    walk(node);
    guardedNames = outerGuardedNames;
  };

  const guardedNamesWith = (names: string[]): ReadonlySet<string> =>
    names.length > 0 ? new Set([...guardedNames, ...names]) : guardedNames;

  const walkGuarded = (node: Node | null | undefined, names: string[]) =>
    walkWithGuardedNames(node, guardedNamesWith(names));

  const walkStatements = (statements: Node[]) => {
    const outerGuardedNames = guardedNames;
    for (const statement of statements) {
      walk(statement);
      if (statement.type === "IfStatement" && alwaysExits(statement.consequent)) {
        guardedNames = guardedNamesWith(guardsOf(statement.test).trueWhenUndeclared);
      }
    }
    guardedNames = outerGuardedNames;
  };

  const walk = (node: Node | null | undefined): void => {
    if (!node) return;

    switch (node.type) {
      case "VariableDeclarator":
        collectBindingsFromPattern(node.id, currentScope.bindings);
        walk(node.init);
        return;

      case "ImportDeclaration":
        for (const specifier of node.specifiers) {
          currentScope.bindings.add(specifier.local.name);
        }
        return;

      case "FunctionDeclaration":
      case "FunctionExpression": {
        if (node.type === "FunctionDeclaration" && node.id) {
          currentScope.bindings.add(node.id.name);
        }
        const functionScope: Scope = { bindings: new Set(["arguments"]), parent: currentScope };
        if (node.type === "FunctionExpression" && node.id) {
          functionScope.bindings.add(node.id.name);
        }
        for (const param of node.params) {
          if (isBindingPattern(param)) {
            collectBindingsFromPattern(param, functionScope.bindings);
          }
        }
        const outerScope = currentScope;
        currentScope = functionScope;
        for (const param of node.params) {
          if (isBindingPattern(param)) walkWithGuardedNames(param, NO_GUARDED_NAMES);
        }
        walkWithGuardedNames(node.body, NO_GUARDED_NAMES);
        currentScope = outerScope;
        return;
      }

      case "ArrowFunctionExpression": {
        const functionScope: Scope = { bindings: new Set(), parent: currentScope };
        for (const param of node.params) {
          if (isBindingPattern(param)) {
            collectBindingsFromPattern(param, functionScope.bindings);
          }
        }
        const outerScope = currentScope;
        currentScope = functionScope;
        for (const param of node.params) {
          if (isBindingPattern(param)) walkWithGuardedNames(param, NO_GUARDED_NAMES);
        }
        walkWithGuardedNames(node.body, NO_GUARDED_NAMES);
        currentScope = outerScope;
        return;
      }

      case "ClassDeclaration":
      case "ClassExpression":
        if (node.id) currentScope.bindings.add(node.id.name);
        walk(node.superClass);
        walkWithGuardedNames(node.body, NO_GUARDED_NAMES);
        return;

      case "CatchClause":
        if (node.param) collectBindingsFromPattern(node.param, currentScope.bindings);
        walk(node.body);
        return;

      case "MemberExpression":
        walk(node.object);
        if (node.computed) walk(node.property);
        return;

      case "UnaryExpression":
        if (
          !options?.includeGuardedReferences &&
          node.operator === "typeof" &&
          node.argument.type === "Identifier"
        ) {
          return;
        }
        walk(node.argument);
        return;

      case "LogicalExpression": {
        const guards = guardsOf(node.left);
        walk(node.left);
        walkGuarded(
          node.right,
          node.operator === "&&"
            ? guards.falseWhenUndeclared
            : node.operator === "||"
              ? guards.trueWhenUndeclared
              : [],
        );
        return;
      }

      case "ConditionalExpression":
      case "IfStatement": {
        const guards = guardsOf(node.test);
        walk(node.test);
        walkGuarded(node.consequent, guards.falseWhenUndeclared);
        walkGuarded(node.alternate, guards.trueWhenUndeclared);
        return;
      }

      case "Program":
      case "BlockStatement":
      case "StaticBlock":
        walkStatements(node.body);
        return;

      case "SwitchCase":
        walk(node.test);
        walkStatements(node.consequent);
        return;

      case "Property":
        if (node.computed) walk(node.key);
        walk(node.value);
        return;

      case "MethodDefinition":
      case "TSAbstractMethodDefinition":
      case "PropertyDefinition":
      case "TSAbstractPropertyDefinition":
      case "AccessorProperty":
      case "TSAbstractAccessorProperty":
        for (const decorator of node.decorators) walk(decorator.expression);
        if (node.computed) walk(node.key);
        walk(node.value);
        return;

      case "LabeledStatement":
        walk(node.body);
        return;

      case "BreakStatement":
      case "ContinueStatement":
        return;

      case "MetaProperty":
        if (node.meta.name === "new") return;
        break;

      case "Identifier":
        if (guardedNames.has(node.name)) return;
        references.push({ name: node.name, scope: currentScope });
        return;

      default:
        break;
    }

    // Generic child walk for all other node types, skipping TS type-annotation fields
    const rec = node as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(rec)) {
      if (key === "type" || TS_TYPE_FIELDS.has(key)) continue;
      if (Array.isArray(value)) {
        for (const item of value) walk(item as Node);
      } else if (value && typeof value === "object" && "type" in value) {
        walk(value as Node);
      }
    }
  };

  walk(program);

  // Free variables = references not bound in their own or any enclosing scope, minus builtins
  const builtins = options?.builtins ?? ES_BUILTINS;
  const freeVars = new Set<string>();
  for (const { name, scope } of references) {
    if (!isBoundInScope(scope, name) && !builtins.has(name)) {
      freeVars.add(name);
    }
  }
  return freeVars;
}
