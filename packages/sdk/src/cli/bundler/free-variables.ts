import { parseSync } from "oxc-parser";
import { internalError } from "#/cli/errors/errors";
import { ES_BUILTINS } from "#/utils/es-builtins";
import type {
  ArrowFunctionExpression,
  BindingPattern,
  BindingRestElement,
  FormalParameterRest,
  Function as FunctionType,
  Node,
  ParamPattern,
} from "@oxc-project/types";

/** Fields that contain TypeScript type annotations (not runtime references). */
const TS_TYPE_FIELDS = new Set([
  "typeAnnotation",
  "typeParameters",
  "returnType",
  "superTypeArguments",
  "typeArguments",
]);

type BoundPattern = BindingPattern | BindingRestElement | FormalParameterRest;

/**
 * Recursively extract binding names from a destructuring pattern node.
 * @param pattern - The binding pattern AST node.
 * @param bindings - Set to collect binding names into.
 */
function collectBindingsFromPattern(pattern: BoundPattern, bindings: Set<string>): void {
  switch (pattern.type) {
    case "Identifier":
      bindings.add(pattern.name);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        collectBindingsFromPattern(prop.type === "Property" ? prop.value : prop, bindings);
      }
      break;
    case "ArrayPattern":
      for (const elem of pattern.elements) {
        if (elem) collectBindingsFromPattern(elem, bindings);
      }
      break;
    case "AssignmentPattern":
      collectBindingsFromPattern(pattern.left, bindings);
      break;
    case "RestElement":
      collectBindingsFromPattern(pattern.argument, bindings);
      break;
  }
}

type FunctionNode = FunctionType | ArrowFunctionExpression;

function isBoundPattern(param: ParamPattern): param is BindingPattern | FormalParameterRest {
  return param.type !== "TSParameterProperty";
}

/**
 * Declarations resolve within the scope they are collected into; references
 * are checked against this chain at the end, once every scope's bindings have
 * been fully collected. A function declared in a block binds to the enclosing
 * function, as it does in the sloppy-mode code of some installed packages.
 */
interface Scope {
  bindings: Set<string>;
  parent: Scope | null;
  /** Whether `var` and function declarations inside it bind here: a function's body, a class static block, or the module root. */
  holdsVars: boolean;
}

function varScopeOf(scope: Scope): Scope {
  let found = scope;
  while (!found.holdsVars && found.parent) found = found.parent;
  return found;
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
  const rootScope: Scope = { bindings: new Set(), parent: null, holdsVars: true };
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

  const walkInScope = (scope: Omit<Scope, "parent">, walkChildren: () => void) => {
    const outerScope = currentScope;
    currentScope = { ...scope, parent: outerScope };
    walkChildren();
    currentScope = outerScope;
  };

  const walkInBlock = (walkChildren: () => void) =>
    walkInScope({ bindings: new Set(), holdsVars: false }, walkChildren);

  const walkFunction = (node: FunctionNode, bindings: Set<string>) => {
    const params = node.params.filter(isBoundPattern);
    for (const param of params) collectBindingsFromPattern(param, bindings);
    walkInScope({ bindings, holdsVars: false }, () => {
      for (const param of params) walkWithGuardedNames(param, NO_GUARDED_NAMES);
      walkInScope({ bindings: new Set(), holdsVars: true }, () =>
        walkWithGuardedNames(node.body, NO_GUARDED_NAMES),
      );
    });
  };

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
      case "VariableDeclaration": {
        const { bindings } = node.kind === "var" ? varScopeOf(currentScope) : currentScope;
        for (const { id, init } of node.declarations) {
          collectBindingsFromPattern(id, bindings);
          walk(id);
          walk(init);
        }
        return;
      }

      case "ImportDeclaration":
        for (const specifier of node.specifiers) {
          currentScope.bindings.add(specifier.local.name);
        }
        return;

      case "ExportNamedDeclaration":
        walk(node.declaration);
        if (!node.source) for (const specifier of node.specifiers) walk(specifier.local);
        return;

      case "ExportAllDeclaration":
        return;

      case "FunctionDeclaration":
        if (node.id) varScopeOf(currentScope).bindings.add(node.id.name);
        walkFunction(node, new Set(["arguments"]));
        return;

      case "FunctionExpression":
        walkFunction(node, new Set(node.id ? ["arguments", node.id.name] : ["arguments"]));
        return;

      case "ArrowFunctionExpression":
        walkFunction(node, new Set());
        return;

      case "ClassDeclaration":
        if (node.id) currentScope.bindings.add(node.id.name);
        walk(node.superClass);
        walkWithGuardedNames(node.body, NO_GUARDED_NAMES);
        return;

      case "ClassExpression":
        walkInBlock(() => {
          if (node.id) currentScope.bindings.add(node.id.name);
          walk(node.superClass);
          walkWithGuardedNames(node.body, NO_GUARDED_NAMES);
        });
        return;

      case "CatchClause":
        walkInBlock(() => {
          if (node.param) collectBindingsFromPattern(node.param, currentScope.bindings);
          walk(node.param);
          walk(node.body);
        });
        return;

      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
        walkInBlock(() => walkChildNodes(node));
        return;

      case "SwitchStatement":
        walk(node.discriminant);
        walkInBlock(() => {
          for (const switchCase of node.cases) walk(switchCase);
        });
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
        walkStatements(node.body);
        return;

      case "BlockStatement":
        walkInBlock(() => walkStatements(node.body));
        return;

      case "StaticBlock":
        walkInScope({ bindings: new Set(), holdsVars: true }, () => walkStatements(node.body));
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

    walkChildNodes(node);
  };

  // Generic child walk, skipping TS type-annotation fields
  const walkChildNodes = (node: Node): void => {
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
