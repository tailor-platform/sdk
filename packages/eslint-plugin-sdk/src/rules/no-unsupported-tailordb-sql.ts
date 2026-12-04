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
const VECTOR_FUNCTION = "vector_similarity";
const SUPPORTED_FUNCTIONS: ReadonlySet<string> = new Set([
  "avg",
  "count",
  "max",
  "min",
  "sum",
  VECTOR_FUNCTION,
]);
// Words that precede a parenthesis without calling a function.
const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  "and",
  "as",
  "between",
  "by",
  "conflict",
  "distinct",
  "else",
  "from",
  "having",
  "ilike",
  "in",
  "into",
  "like",
  "not",
  "on",
  "or",
  "returning",
  "select",
  "then",
  "values",
  "when",
  "where",
]);
// Calls whose result Kysely inlines into the SQL as an identifier: on `sql`, the expression
// builder, or destructured from it.
const REFERENCE_FUNCTIONS: ReadonlySet<string> = new Set(["ref", "table"]);
// `sql` methods whose result Kysely inlines as SQL text; the same names elsewhere are values.
const SQL_TEXT_METHODS: ReadonlySet<string> = new Set(["id", "join", "raw"]);
const UNTYPED_LEFT_OPERATORS: ReadonlySet<string> = new Set([
  "!~",
  "!~*",
  "ilike",
  "in",
  "is",
  "is not",
  "like",
  "not ilike",
  "not in",
  "not like",
  "~",
  "~*",
]);
const UNTYPED_LEFT_PATTERN = new RegExp(
  String.raw`\$(\d+)\s*(?:${[...UNTYPED_LEFT_OPERATORS, "between", "not between"]
    .map((operator) => {
      const pattern = operator.replaceAll("*", String.raw`\*`).replaceAll(" ", String.raw`\s+`);
      return /\w$/.test(operator) ? String.raw`${pattern}\b` : pattern;
    })
    .join("|")})`,
  "gi",
);
// The last of these before a `vector_similarity(` is the clause it sits in.
const CLAUSE_KEYWORD =
  /\b(?:select|from|where|group\s+by|having|order\s+by|limit|offset|returning|set|values|on)\b/gi;

const CONSTRUCTS = {
  asNameParenthesis: "`AS` and a name followed by `(`",
  case: "`CASE`",
  conflict: "`ON CONFLICT` on several columns",
  distinct: "`SELECT DISTINCT`",
  nulls: "`NULLS FIRST` or `NULLS LAST`",
  parenthesizedLimit: "a parenthesized `LIMIT` or `OFFSET`",
  subquery: "a subquery",
  union: "`UNION`",
  untypedLeft: "a parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`",
  using: "`USING`",
  vector: "`vector_similarity` other than `ORDER BY vector_similarity(column, value)`",
  with: "`WITH`",
};
const RAW_CONSTRUCTS: readonly [RegExp, string][] = [
  [/\bselect\s+distinct\b/i, CONSTRUCTS.distinct],
  [/^\s*with\b/i, CONSTRUCTS.with],
  [/\bunion\b/i, CONSTRUCTS.union],
  [/\(\s*select\b/i, CONSTRUCTS.subquery],
  [/\bnulls\s+(first|last)\b/i, CONSTRUCTS.nulls],
  [/\bon\s+conflict\s*\([^)]*,/i, CONSTRUCTS.conflict],
  [/\bcase\b/i, CONSTRUCTS.case],
  [/\busing\b/i, CONSTRUCTS.using],
  [/\b(?:limit|offset)\s*\(/i, CONSTRUCTS.parenthesizedLimit],
  [/\bas\s+\w*\s+\(/i, CONSTRUCTS.asNameParenthesis],
];

function functionConstruct(name: string): string {
  return `the \`${name.toLowerCase()}\` function`;
}

function isSupportedFunction(name: string): boolean {
  return SUPPORTED_FUNCTIONS.has(name.toLowerCase());
}

function identifierName(node: AstNode | null | undefined): string | null {
  const value = unwrapExpression(node);
  return value?.type === "Identifier" ? value.name : null;
}

/** The function a call names: `ref` in `eb.ref(...)` and in a destructured `ref(...)`. */
function calleeName(call: AstCallExpression): string | null {
  return methodName(call) ?? identifierName(call.callee);
}

type InterpolationKind = "parameter" | "literal" | "sql";

/** How Kysely puts an interpolated value into the SQL: a `$n` parameter, a literal, or SQL text. */
function interpolationKind(
  context: Rule.RuleContext,
  imports: ImportTracker,
  node: AstNode | null | undefined,
): InterpolationKind {
  const value = resolveValue(context, node);
  if (value?.type === "TaggedTemplateExpression") return "sql";
  if (value?.type !== "CallExpression") return "parameter";
  const name = calleeName(value) ?? "";
  if (name === "lit") return "literal";
  if (REFERENCE_FUNCTIONS.has(name)) return "sql";
  return SQL_TEXT_METHODS.has(name) && imports.importedAs(callReceiver(value), "sql")
    ? "sql"
    : "parameter";
}

function isRawValue(text: string, kindOf: (index: number) => InterpolationKind): boolean {
  const placeholder = /^\$(\d+)$/.exec(text);
  if (placeholder !== null) return kindOf(Number(placeholder[1])) !== "sql";
  return /^(?:[+-]?\d+(?:\.\d+)?|true|false|null|)$/i.test(text);
}

/**
 * Whether a `vector_similarity(` in the text is misused. A fragment with no clause keyword before
 * it sits where the call receiving the template puts it; outside a query it is left alone.
 */
function rawVectorMisuse(
  context: Rule.RuleContext,
  template: AstTaggedTemplate,
  text: string,
  kindOf: (index: number) => InterpolationKind,
): boolean {
  for (const match of text.matchAll(/\b(vector_similarity)\s*\(([^()]*)\)/gi)) {
    const clause = [...text.slice(0, match.index).matchAll(CLAUSE_KEYWORD)].at(-1)?.[0];
    if (clause === undefined && receivingQueryMethod(context, template) === null) continue;
    const inOrderBy =
      clause === undefined
        ? nearestReceivingMethod(template) === "orderBy"
        : /^order\s+by$/i.test(clause);
    const [, value, ...extra] = (match[2] ?? "").split(",");
    if (
      match[1] !== VECTOR_FUNCTION ||
      !inOrderBy ||
      value === undefined ||
      extra.length > 0 ||
      !isRawValue(value.trim(), kindOf)
    ) {
      return true;
    }
  }
  return false;
}

function rawSqlConstruct(
  context: Rule.RuleContext,
  imports: ImportTracker,
  template: AstTaggedTemplate,
): string | null {
  const { expressions, quasis } = template.quasi;
  const kindOf = (index: number) => interpolationKind(context, imports, expressions[index - 1]);
  const text = quasis
    .map(
      (quasi, index) => `${index === 0 ? "" : `$${index}`}${quasi.value.cooked ?? quasi.value.raw}`,
    )
    .join("")
    .replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (blanked) =>
      blanked.startsWith('"') ? " _ " : " ",
    )
    .replaceAll(/\binto\s+\w+(?=\s*\()/gi, "into");
  const construct = RAW_CONSTRUCTS.find(([pattern]) => pattern.test(text));
  if (construct !== undefined) return construct[1];
  for (const [, index = ""] of text.matchAll(UNTYPED_LEFT_PATTERN)) {
    if (kindOf(Number(index)) === "parameter") return CONSTRUCTS.untypedLeft;
  }
  if (rawVectorMisuse(context, template, text, kindOf)) return CONSTRUCTS.vector;
  for (const [, name = ""] of text.matchAll(/\b([a-z_]\w*)\s*\(/gi)) {
    if (!SQL_KEYWORDS.has(name.toLowerCase()) && !isSupportedFunction(name)) {
      return functionConstruct(name);
    }
  }
  return null;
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
  if (name !== "coalesce") return null;
  const owner = unwrapExpression(callReceiver(call));
  return (identifierName(owner) ?? memberName(owner)) === "fn" ? name : null;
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
  if (comparison || between) return CONSTRUCTS.untypedLeft;
  return method === "case" ? CONSTRUCTS.case : null;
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

function builderConstruct(context: Rule.RuleContext, call: AstCallExpression): string | null {
  const called = calledFunction(call);
  if (called?.toLowerCase() === VECTOR_FUNCTION) {
    if (receivingQueryMethod(context, call) === null) return null;
    return isVectorMisuse(call, called) ? CONSTRUCTS.vector : null;
  }
  if (called !== null && !isSupportedFunction(called)) {
    return receivingQueryMethod(context, call) === null ? null : functionConstruct(called);
  }
  const expression = expressionConstruct(call);
  if (expression !== null) {
    return receivingQueryMethod(context, call) === null ? null : expression;
  }
  const method = methodName(call);
  if (method === null) return null;
  if (method === "using" && queryMethods(context, call).includes("deleteFrom")) {
    return CONSTRUCTS.using;
  }
  if (DISTINCT_METHODS.has(method) && queryMethods(context, call).includes("selectFrom")) {
    return CONSTRUCTS.distinct;
  }
  if (UNION_METHODS.has(method) && queryMethods(context, call).includes("selectFrom")) {
    return CONSTRUCTS.union;
  }
  if (
    WITH_METHODS.has(method) &&
    call.arguments.length === 2 &&
    startsQuery(queryMethods(context, outermostCall(call)))
  ) {
    return CONSTRUCTS.with;
  }
  if (
    NULLS_METHODS.has(method) &&
    [...receivingCalls(call)].some((entry) => methodName(entry) === "orderBy")
  ) {
    return CONSTRUCTS.nulls;
  }
  if (
    method === "columns" &&
    (literalElements(call.arguments[0])?.length ?? 0) > 1 &&
    callbackParameterMethod(context, call) === "onConflict"
  ) {
    return CONSTRUCTS.conflict;
  }
  if (method === "selectFrom") {
    const query = outermostCall(call);
    if (isEnded(queryMethods(context, query))) return null;
    const receiver = receivingQueryMethod(context, query);
    return receiver === null || SET_METHODS.has(receiver) ? null : CONSTRUCTS.subquery;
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
      unsupported: "TailorDB does not accept {{construct}}, so this query fails at runtime.",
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
          const construct = builderConstruct(context, call);
          if (construct !== null) {
            const callee = unwrapExpression(call.callee);
            report(callee?.type === "MemberExpression" ? callee.property : call, construct);
            continue;
          }
          for (const argument of subqueryArguments(context, call)) {
            report(argument, CONSTRUCTS.subquery);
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
