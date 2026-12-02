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
import { findVariable, kyselyImportTracker, resolveValue } from "../lib/sdk-bindings.js";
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
const TERMINAL_METHOD = /^(compile|execute|explain|stream|toOperationNode)/;
const WITH_METHODS: ReadonlySet<string> = new Set(["with", "withRecursive"]);
const NULLS_METHODS: ReadonlySet<string> = new Set(["nullsFirst", "nullsLast"]);
const SUPPORTED_FUNCTIONS: ReadonlySet<string> = new Set([
  "avg",
  "count",
  "max",
  "min",
  "sum",
  "vector_similarity",
]);
// Words that precede a parenthesis without calling a function.
const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  "and",
  "as",
  "between",
  "by",
  "case",
  "conflict",
  "distinct",
  "else",
  "from",
  "having",
  "ilike",
  "in",
  "into",
  "like",
  "limit",
  "not",
  "offset",
  "on",
  "or",
  "select",
  "then",
  "using",
  "values",
  "when",
  "where",
]);

const CONSTRUCTS = {
  conflict: "`ON CONFLICT` on several columns",
  distinct: "`SELECT DISTINCT`",
  nulls: "`NULLS FIRST` or `NULLS LAST`",
  subquery: "a subquery",
  union: "`UNION`",
  with: "`WITH`",
};
const RAW_CONSTRUCTS: readonly [RegExp, string][] = [
  [/\bselect\s+distinct\b/i, CONSTRUCTS.distinct],
  [/^\s*with\b/i, CONSTRUCTS.with],
  [/\bunion\b/i, CONSTRUCTS.union],
  [/\(\s*select\b/i, CONSTRUCTS.subquery],
  [/\bnulls\s+(first|last)\b/i, CONSTRUCTS.nulls],
  [/\bon\s+conflict\s*\([^)]*,/i, CONSTRUCTS.conflict],
];

function functionConstruct(name: string): string {
  return `the \`${name.toLowerCase()}\` function`;
}

function isSupportedFunction(name: string): boolean {
  return SUPPORTED_FUNCTIONS.has(name.toLowerCase());
}

function rawSqlConstruct(template: AstTaggedTemplate): string | null {
  const text = template.quasi.quasis
    .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
    .join("$1")
    .replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (token) =>
      /^["']/.test(token) ? "''" : " ",
    )
    .replaceAll(/\binto\s+\w+/gi, "into");
  const construct = RAW_CONSTRUCTS.find(([pattern]) => pattern.test(text));
  if (construct !== undefined) return construct[1];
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
  const callee = unwrapExpression(call.callee);
  const name = callee?.type === "Identifier" ? callee.name : memberName(callee);
  if (name === "fn") return staticString(call.arguments[0]);
  if (name !== "coalesce") return null;
  const owner = unwrapExpression(callReceiver(call));
  const ownerName = owner?.type === "Identifier" ? owner.name : memberName(owner);
  return ownerName === "fn" ? name : null;
}

function builderConstruct(context: Rule.RuleContext, call: AstCallExpression): string | null {
  const called = calledFunction(call);
  if (called !== null && !isSupportedFunction(called)) {
    return receivingQueryMethod(context, call) === null ? null : functionConstruct(called);
  }
  const method = methodName(call);
  if (method === null) return null;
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
          const construct = rawSqlConstruct(template);
          if (construct !== null) report(template, construct);
        }
      },
    };
  },
} satisfies Rule.RuleModule;

export default rule;
