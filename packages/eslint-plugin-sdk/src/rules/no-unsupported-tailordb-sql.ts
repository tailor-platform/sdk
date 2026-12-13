import {
  functionConstruct,
  isAggregateFunction,
  isSupportedFunction,
  type SqlValueKind,
  UNSUPPORTED_SQL,
  UNTYPED_LEFT_OPERATORS,
  unsupportedSqlConstruct,
  unsupportedSqlMessage,
  VECTOR_FUNCTION,
} from "@tailor-platform/shared/tailordb-sql";
import {
  type AstCallExpression,
  type AstNode,
  isFunctionExpression,
  literalElements,
  memberName,
  parentOf,
  staticString,
  unwrapExpression,
} from "../lib/ast.js";
import { callReceiver, chainCalls, methodName, outermostCall } from "../lib/chain.js";
import {
  findVariable,
  type ImportTracker,
  kyselyImportTracker,
  resolveValue,
} from "../lib/sdk-bindings.js";
import type { Rule } from "eslint";

type AstTaggedTemplate = Extract<AstNode, { type: "TaggedTemplateExpression" }>;

const QUERY_STARTS: ReadonlySet<string> = new Set([
  "deleteFrom",
  "insertInto",
  "selectFrom",
  "updateTable",
]);
const DISTINCT_METHODS: ReadonlySet<string> = new Set(["distinct", "distinctOn"]);
const UNION_METHODS: ReadonlySet<string> = new Set(["union", "unionAll"]);
const SET_METHODS: ReadonlySet<string> = new Set([
  ...UNION_METHODS,
  "except",
  "exceptAll",
  "intersect",
  "intersectAll",
]);
// Methods that end a query, so a query built after or around them is a separate one.
const TERMINAL_METHOD = /^(compile|execute)/;
const WITH_METHODS: ReadonlySet<string> = new Set(["with", "withRecursive"]);
const NULLS_METHODS: ReadonlySet<string> = new Set(["nullsFirst", "nullsLast"]);
// Calls whose result Kysely inlines into the SQL as an identifier: on `sql`, the expression
// builder, or destructured from it.
const REFERENCE_FUNCTIONS: ReadonlySet<string> = new Set(["ref", "table"]);
// `sql` methods whose result Kysely inlines as SQL text; the same names elsewhere are values.
const SQL_TEXT_METHODS: ReadonlySet<string> = new Set(["id", "join", "raw"]);
const SELECT_LIST_METHODS: ReadonlySet<string> = new Set(["returning", "select"]);
const ARITHMETIC_OPERATORS: ReadonlySet<string> = new Set(["+", "-", "*", "/"]);
const IS_OTHER_OPERATORS: ReadonlySet<string> = new Set([
  "is distinct from",
  "is not distinct from",
]);
const CONFLICT_ACTIONS: ReadonlySet<string> = new Set(["doNothing", "doUpdateSet"]);
const CONFLICT_TARGETS: ReadonlySet<string> = new Set(["column", "columns", "expression"]);
const TUPLE_METHODS: ReadonlySet<string> = new Set(["refTuple", "tuple"]);
// Methods of Kysely's `fn` module and the SQL function each calls.
const FN_METHOD_FUNCTIONS: ReadonlyMap<string, string> = new Map([
  ["avg", "avg"],
  ["coalesce", "coalesce"],
  ["count", "count"],
  ["countAll", "count"],
  ["max", "max"],
  ["min", "min"],
  ["sum", "sum"],
]);

function identifierName(node: AstNode | null | undefined): string | null {
  const value = unwrapExpression(node);
  return value?.type === "Identifier" ? value.name : null;
}

/** The function a call names: `ref` in `eb.ref(...)` and in a destructured `ref(...)`. */
function calleeName(call: AstCallExpression): string | null {
  return methodName(call) ?? identifierName(call.callee);
}

/** How Kysely puts an interpolated value into the SQL: a `$n` parameter, a literal, or SQL text. */
function interpolationKind(
  context: Rule.RuleContext,
  imports: ImportTracker,
  node: AstNode | null | undefined,
): SqlValueKind {
  const value = resolveValue(context, node);
  if (value?.type === "TaggedTemplateExpression") return "sql";
  if (value?.type === "ConditionalExpression") {
    const kind = interpolationKind(context, imports, value.consequent);
    return interpolationKind(context, imports, value.alternate) === kind ? kind : "parameter";
  }
  if (value?.type !== "CallExpression") return "parameter";
  const name = calleeName(value) ?? "";
  if (name === "lit") return "literal";
  if (REFERENCE_FUNCTIONS.has(name)) return "sql";
  const fnCall = name === "distinct" ? unwrapExpression(callReceiver(value)) : value;
  if (fnCall?.type === "CallExpression" && calledFunction(fnCall) !== null) return "sql";
  if (arithmeticOperands(context, value) !== null) return "sql";
  return SQL_TEXT_METHODS.has(name) && imports.importedAs(callReceiver(value), "sql")
    ? "sql"
    : "parameter";
}

function rawSqlConstruct(
  context: Rule.RuleContext,
  imports: ImportTracker,
  template: AstTaggedTemplate,
): string | null {
  const { expressions, quasis } = template.quasi;
  const text = quasis
    .map(
      (quasi, index) => `${index === 0 ? "" : `$${index}`}${quasi.value.cooked ?? quasi.value.raw}`,
    )
    .join("");
  return unsupportedSqlConstruct(text, {
    placeholderKind: (index) => interpolationKind(context, imports, expressions[index - 1]),
    unclausedPlacement: () => {
      if (receivingQueryMethod(context, template) === null) return "outsideQuery";
      const method = nearestReceivingMethod(template) ?? "";
      if (method === "orderBy") return "orderBy";
      return SELECT_LIST_METHODS.has(method) ? "selectList" : "elsewhere";
    },
  });
}

function queryMethods(context: Rule.RuleContext, call: AstNode | null | undefined): string[] {
  const resolve = (node: AstNode): AstNode | null | undefined => {
    const value = unwrapExpression(node);
    if (value?.type !== "Identifier") return value;
    const definition = findVariable(context.sourceCode, value)?.defs[0];
    return definition?.type === "Variable" ? definition.node.init : null;
  };
  return chainCalls(call, resolve).flatMap((entry) => methodName(entry) ?? []);
}

function startsQuery(methods: readonly string[]): boolean {
  return methods.some((method) => QUERY_STARTS.has(method));
}

function isEnded(methods: readonly string[]): boolean {
  return methods.some((method) => TERMINAL_METHOD.test(method));
}

/** The calls that receive a node, or an inline function around it, as an argument. */
function* receivingCalls(node: AstNode): Generator<AstCallExpression> {
  let current = node;
  for (let parent = parentOf(current); parent !== null; parent = parentOf(current)) {
    if (isFunctionExpression(current) && current.async) return;
    if (parent.type === "CallExpression" && parent.callee !== current) yield parent;
    current = parent;
  }
}

/** The method of the call that receives a node, or an inline function around it, first. */
function nearestReceivingMethod(node: AstNode): string | null {
  const [call] = receivingCalls(node);
  return call === undefined ? null : methodName(call);
}

function receivingQueryMethod(context: Rule.RuleContext, node: AstNode): string | null {
  for (const call of receivingCalls(node)) {
    const methods = queryMethods(context, call);
    if (startsQuery(methods) && !isEnded(methods)) return methodName(call);
  }
  return null;
}

function callbackParameterMethod(
  context: Rule.RuleContext,
  call: AstCallExpression,
): string | null {
  const receiver = unwrapExpression(callReceiver(call));
  if (receiver?.type !== "Identifier") return null;
  const definition = findVariable(context.sourceCode, receiver)?.defs[0];
  if (definition?.type !== "Parameter") return null;
  const parent = parentOf(definition.node as AstNode);
  return parent?.type === "CallExpression" ? methodName(parent) : null;
}

function calledFunction(call: AstCallExpression): string | null {
  const name = calleeName(call);
  if (name === "fn") return staticString(call.arguments[0]);
  const called = FN_METHOD_FUNCTIONS.get(name ?? "");
  if (called === undefined) return null;
  const owner = unwrapExpression(callReceiver(call));
  return (identifierName(owner) ?? memberName(owner)) === "fn" ? called : null;
}

function isAggregateCall(node: AstNode | null | undefined): boolean {
  const value = unwrapExpression(node);
  if (value?.type !== "CallExpression") return false;
  const called = calledFunction(value);
  return called !== null && isAggregateFunction(called);
}

/** Whether a name is a function's parameter, as a Kysely callback's expression builder is. */
function isCallbackParameter(context: Rule.RuleContext, node: AstNode | null | undefined): boolean {
  const value = unwrapExpression(node);
  if (value?.type !== "Identifier") return false;
  return findVariable(context.sourceCode, value)?.defs[0]?.type === "Parameter";
}

/** The operands of `eb(left, op, right)` or `eb.parens(...)` with an arithmetic `op`. */
function arithmeticOperands(
  context: Rule.RuleContext,
  call: AstCallExpression,
): [AstNode | undefined, AstNode | undefined] | null {
  const [left, operator, right] = call.arguments;
  if (!ARITHMETIC_OPERATORS.has(staticString(operator) ?? "")) return null;
  const builder = methodName(call) === "parens" ? callReceiver(call) : call.callee;
  return isCallbackParameter(context, builder) ? [left, right] : null;
}

/** Whether a call's callee is a global, such as `Number` or `Math.max`. */
function callsGlobal(context: Rule.RuleContext, call: AstCallExpression): boolean {
  let root = unwrapExpression(call.callee);
  while (root?.type === "MemberExpression") root = unwrapExpression(root.object);
  if (root?.type !== "Identifier") return false;
  return (findVariable(context.sourceCode, root)?.defs.length ?? 0) === 0;
}

/** Whether Kysely binds an operand as a parameter: a JavaScript value, not an expression. */
function bindsParameter(context: Rule.RuleContext, node: AstNode | null | undefined): boolean {
  const value = resolveValue(context, node);
  switch (value?.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "TaggedTemplateExpression":
      return false;
    case "CallExpression":
      return callsGlobal(context, value);
    case "ConditionalExpression":
      return bindsParameter(context, value.consequent) || bindsParameter(context, value.alternate);
    case "LogicalExpression":
      return bindsParameter(context, value.left) || bindsParameter(context, value.right);
    default:
      return true;
  }
}

/** Whether a call is on an expression builder, or on a name destructured from one. */
function callsExpressionBuilder(context: Rule.RuleContext, call: AstCallExpression): boolean {
  return isCallbackParameter(context, callReceiver(call) ?? call.callee);
}

/** Whether a call is `val()` on an expression builder, destructured from one, or on `sql`. */
function isValueCall(
  context: Rule.RuleContext,
  imports: ImportTracker,
  call: AstCallExpression,
): boolean {
  if (calleeName(call) !== "val") return false;
  return callsExpressionBuilder(context, call) || imports.importedAs(callReceiver(call), "sql");
}

/** Where TailorDB reads a node as a scalar expression: in the select list or an aggregate. */
function scalarPosition(
  context: Rule.RuleContext,
  node: AstNode,
): "selectList" | "aggregateArgument" | null {
  for (const call of receivingCalls(node)) {
    if (isAggregateCall(call)) {
      return receivingQueryMethod(context, call) === null ? null : "aggregateArgument";
    }
    if (arithmeticOperands(context, call) !== null) continue;
    return SELECT_LIST_METHODS.has(methodName(call) ?? "") && isInQuery(context, call)
      ? "selectList"
      : null;
  }
  return null;
}

function isInQuery(context: Rule.RuleContext, call: AstCallExpression): boolean {
  return receivingQueryMethod(context, call) !== null || startsQuery(queryMethods(context, call));
}

/** Whether a comparison puts anything but `NULL` after `IS`. */
function isOtherComparison(call: AstCallExpression): boolean {
  const operator = staticString(call.arguments[1]) ?? "";
  if (IS_OTHER_OPERATORS.has(operator)) return true;
  const right = unwrapExpression(call.arguments[2]);
  return (
    (operator === "is" || operator === "is not") &&
    right?.type === "Literal" &&
    typeof right.value === "boolean"
  );
}

/** Whether an `onConflict` callback's action names no target column. */
function lacksConflictTarget(context: Rule.RuleContext, call: AstCallExpression): boolean {
  const chain = chainCalls(call, (node) => node);
  const first = chain.at(-1) ?? call;
  return (
    callbackParameterMethod(context, first) === "onConflict" &&
    !chain.some((entry) => CONFLICT_TARGETS.has(methodName(entry) ?? ""))
  );
}

/** A construct TailorDB rejects in the clause a builder call sits in. */
function clauseConstruct(
  context: Rule.RuleContext,
  imports: ImportTracker,
  call: AstCallExpression,
): string | null {
  const operands = arithmeticOperands(context, call);
  if ((operands !== null || isAggregateCall(call)) && nearestReceivingMethod(call) === "orderBy") {
    return receivingQueryMethod(context, call) === null ? null : UNSUPPORTED_SQL.orderBy;
  }
  if (operands !== null) {
    const position = scalarPosition(context, call);
    if (position === "selectList" && operands.some(isAggregateCall)) {
      return UNSUPPORTED_SQL.aggregateExpression;
    }
    if (position !== null && bindsParameter(context, operands[1])) {
      return UNSUPPORTED_SQL.scalarParameter;
    }
  }
  if (isValueCall(context, imports, call) && scalarPosition(context, call) !== null) {
    return UNSUPPORTED_SQL.scalarParameter;
  }
  const method = methodName(call) ?? "";
  if (method === "over" && isInQuery(context, call)) {
    return functionConstruct("over");
  }
  if (isOtherComparison(call) && isInQuery(context, call)) return UNSUPPORTED_SQL.isOther;
  if (CONFLICT_ACTIONS.has(method) && lacksConflictTarget(context, call)) {
    return UNSUPPORTED_SQL.conflictTarget;
  }
  return null;
}

/** Whether `node` is `<builder>.val(...)` on the expression builder named `builder`. */
function isValueOf(builder: string | null, node: AstNode | null | undefined): boolean {
  const value = unwrapExpression(node);
  return (
    builder !== null &&
    value?.type === "CallExpression" &&
    methodName(value) === "val" &&
    identifierName(callReceiver(value)) === builder
  );
}

/** A grammar construct the query builder emits through an expression builder `eb`. */
function expressionConstruct(call: AstCallExpression): string | null {
  const method = methodName(call);
  const [left, operator] = call.arguments;
  const builder = identifierName(method === "parens" ? callReceiver(call) : call.callee);
  const comparison =
    UNTYPED_LEFT_OPERATORS.has(staticString(operator) ?? "") && isValueOf(builder, left);
  const between = method === "between" && isValueOf(identifierName(callReceiver(call)), left);
  if (comparison || between) return UNSUPPORTED_SQL.untypedLeft;
  return method === "case" ? UNSUPPORTED_SQL.case : null;
}

/** Whether a `fn()` argument names a column: a string, which Kysely reads as one, or `ref()`. */
function isColumnArgument(node: AstNode | null | undefined): boolean {
  const value = unwrapExpression(node);
  if (staticString(value) !== null) return true;
  return value?.type === "CallExpression" && calleeName(value) === "ref";
}

/** Whether `fn("vector_similarity", args)` is not `ORDER BY vector_similarity(col, value)`. */
function isVectorMisuse(call: AstCallExpression, called: string): boolean {
  const args = literalElements(call.arguments[1]);
  return (
    called !== VECTOR_FUNCTION ||
    nearestReceivingMethod(call) !== "orderBy" ||
    (args !== null && (args.length !== 2 || isColumnArgument(args[1])))
  );
}

function builderConstruct(
  context: Rule.RuleContext,
  imports: ImportTracker,
  call: AstCallExpression,
): string | null {
  const called = calledFunction(call);
  if (called?.toLowerCase() === VECTOR_FUNCTION) {
    if (receivingQueryMethod(context, call) === null) return null;
    return isVectorMisuse(call, called) ? UNSUPPORTED_SQL.vector : null;
  }
  if (called !== null && !isSupportedFunction(called)) {
    return receivingQueryMethod(context, call) === null ? null : functionConstruct(called);
  }
  if (TUPLE_METHODS.has(calleeName(call) ?? "") && callsExpressionBuilder(context, call)) {
    return receivingQueryMethod(context, call) === null ? null : UNSUPPORTED_SQL.rowValue;
  }
  const expression = expressionConstruct(call);
  if (expression !== null) {
    return receivingQueryMethod(context, call) === null ? null : expression;
  }
  const clause = clauseConstruct(context, imports, call);
  if (clause !== null) return clause;
  const method = methodName(call);
  if (method === null) return null;
  if (method === "using" && queryMethods(context, call).includes("deleteFrom")) {
    return UNSUPPORTED_SQL.using;
  }
  if (method === "from" && queryMethods(context, call).includes("updateTable")) {
    return UNSUPPORTED_SQL.updateFrom;
  }
  if (DISTINCT_METHODS.has(method) && queryMethods(context, call).includes("selectFrom")) {
    return UNSUPPORTED_SQL.distinct;
  }
  if (UNION_METHODS.has(method) && queryMethods(context, call).includes("selectFrom")) {
    return UNSUPPORTED_SQL.union;
  }
  if (
    WITH_METHODS.has(method) &&
    call.arguments.length === 2 &&
    startsQuery(queryMethods(context, outermostCall(call)))
  ) {
    return UNSUPPORTED_SQL.with;
  }
  if (
    NULLS_METHODS.has(method) &&
    [...receivingCalls(call)].some((entry) => methodName(entry) === "orderBy")
  ) {
    return UNSUPPORTED_SQL.nulls;
  }
  if (
    method === "columns" &&
    (literalElements(call.arguments[0])?.length ?? 0) > 1 &&
    callbackParameterMethod(context, call) === "onConflict"
  ) {
    return UNSUPPORTED_SQL.conflict;
  }
  if (method === "selectFrom") {
    const query = outermostCall(call);
    if (isEnded(queryMethods(context, query))) return null;
    const receiver = receivingQueryMethod(context, query);
    return receiver === null || SET_METHODS.has(receiver) ? null : UNSUPPORTED_SQL.subquery;
  }
  return null;
}

/** The arguments of a query's call that name a `const` holding a query never ended. */
function subqueryArguments(context: Rule.RuleContext, call: AstCallExpression): AstNode[] {
  if (SET_METHODS.has(methodName(call) ?? "")) return [];
  const candidates = call.arguments.filter((argument) => {
    if (unwrapExpression(argument)?.type !== "Identifier") return false;
    const methods = queryMethods(context, resolveValue(context, argument));
    return methods.includes("selectFrom") && !isEnded(methods);
  });
  return candidates.length > 0 && startsQuery(queryMethods(context, call)) ? candidates : [];
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow SQL that TailorDB does not accept in Kysely queries.",
    },
    messages: {
      unsupported: unsupportedSqlMessage("{{construct}}"),
    },
    schema: [],
  },
  create(context) {
    const imports = kyselyImportTracker(context);
    const calls: AstCallExpression[] = [];
    const templates: AstTaggedTemplate[] = [];
    const report = (node: AstNode, construct: string) =>
      context.report({ node: node as Rule.Node, messageId: "unsupported", data: { construct } });

    return {
      ImportDeclaration: (node) => imports.track(node),
      CallExpression: (node) => calls.push(node),
      TaggedTemplateExpression: (node) => templates.push(node),
      "Program:exit"() {
        for (const call of calls) {
          const construct = builderConstruct(context, imports, call);
          if (construct !== null) {
            const callee = unwrapExpression(call.callee);
            report(callee?.type === "MemberExpression" ? callee.property : call, construct);
            continue;
          }
          for (const argument of subqueryArguments(context, call)) {
            report(argument, UNSUPPORTED_SQL.subquery);
          }
        }
        for (const template of templates) {
          if (!imports.importedAs(template.tag, "sql")) continue;
          const construct = rawSqlConstruct(context, imports, template);
          if (construct !== null) report(template, construct);
        }
      },
    };
  },
} satisfies Rule.RuleModule;

export default rule;
