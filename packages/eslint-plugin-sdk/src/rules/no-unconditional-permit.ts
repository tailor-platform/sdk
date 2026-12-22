import { loggedInValue, TAILORDB_PERMISSION_OPERATORS } from "@tailor-platform/shared/permission";
import {
  type AstArrayExpression,
  type AstCallExpression,
  type AstNode,
  isValueReference,
  literalElements,
  literalProperties,
  literalProperty,
  memberName,
  namedProperty,
  objectProperty,
  staticBoolean,
  staticString,
  unwrapExpression,
} from "../lib/ast.js";
import { callReceiver, chainCalls, methodName, outermostCall } from "../lib/chain.js";
import {
  type ConditionTuple,
  conditionTuples,
  operand,
  policyPermit,
} from "../lib/resolver-permission.js";
import {
  configureImportTracker,
  type ImportTracker,
  resolveValue,
  sdkChainRoot,
} from "../lib/sdk-bindings.js";
import type { Rule } from "eslint";

type IdentifierNode = Extract<Rule.Node, { type: "Identifier" }>;
type AstProgram = Extract<AstNode, { type: "Program" }>;
type MemberExpressionNode = Extract<Rule.Node, { type: "MemberExpression" }>;

const UNSAFE_CONSTANTS: ReadonlySet<string> = new Set([
  "unsafeAllowAllTypePermission",
  "unsafeAllowAllGqlPermission",
  "unsafeAllowAllIdPPermission",
]);

const RECORD_ACTIONS = ["create", "read", "update", "delete"] as const;
const TARGET_RECORD_OPERANDS = ["record", "oldRecord"];
const WRITE_ACTIONS = ["create", "update", "delete"] as const;
const GQL_WRITE_ACTIONS = [...WRITE_ACTIONS, "bulkUpsert"];
type WriteAction = (typeof WRITE_ACTIONS)[number];
const TAILORDB_OPERATOR_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries(TAILORDB_PERMISSION_OPERATORS),
);
const TAILORDB_OPERATORS: ReadonlySet<string> = new Set(TAILORDB_OPERATOR_NAMES.keys());

function isDbTableReceiver(
  context: Rule.RuleContext,
  imports: ImportTracker,
  node: AstNode | null | undefined,
): boolean {
  const root = sdkChainRoot(context, imports, node);
  return root?.receiver === "db" && (root.method === "type" || root.method === "table");
}

function permissionArgument(
  context: Rule.RuleContext,
  imports: ImportTracker,
  call: AstCallExpression,
): AstNode | null {
  if (imports.callName(call) === "defineIdp") {
    const options = resolveValue(context, call.arguments[1]);
    const property = objectProperty(options, "permission");
    return property?.value ?? null;
  }
  const method = methodName(call);
  if (method !== "permission" && method !== "gqlPermission") return null;
  if (!isDbTableReceiver(context, imports, callReceiver(call))) return null;
  return call.arguments[0] ?? null;
}

function isUnconditionalObjectEntry(context: Rule.RuleContext, entry: AstNode): boolean {
  const conditions = objectProperty(entry, "conditions");
  const permit = objectProperty(entry, "permit");
  if (conditions === null || permit === null) return false;
  const conditionsValue = resolveValue(context, conditions.value);
  return (
    conditionsValue?.type === "ArrayExpression" &&
    conditionsValue.elements.length === 0 &&
    staticBoolean(permit.value) === true
  );
}

function isUnconditionalShorthandEntry(entry: AstArrayExpression): boolean {
  let permit = true;
  for (const element of entry.elements) {
    if (element === null || element.type === "SpreadElement") return false;
    const value = staticBoolean(element);
    if (value === null) return false;
    permit = value;
  }
  return permit;
}

function isUnconditionalEntry(context: Rule.RuleContext, entry: AstNode): boolean {
  return entry.type === "ObjectExpression"
    ? isUnconditionalObjectEntry(context, entry)
    : entry.type === "ArrayExpression" && isUnconditionalShorthandEntry(entry);
}

/** The entries of a list, resolved through `const` values; spread entries are left out. */
function listEntries(context: Rule.RuleContext, node: AstNode | null | undefined): AstNode[] {
  const entries = resolveValue(context, node);
  if (entries?.type !== "ArrayExpression") return [];
  return entries.elements.flatMap((element) => {
    if (element === null || element.type === "SpreadElement") return [];
    return resolveValue(context, element) ?? [];
  });
}

/** The entries of a GraphQL policy list, or of every list in a record or IdP permission. */
function permissionEntries(context: Rule.RuleContext, node: AstNode): AstNode[] {
  const value = resolveValue(context, node);
  if (value?.type === "ArrayExpression") return listEntries(context, value);
  if (value?.type !== "ObjectExpression") return [];
  return value.properties.flatMap((property) =>
    property.type === "Property" ? listEntries(context, property.value) : [],
  );
}

function operatorName(context: Rule.RuleContext, tuple: ConditionTuple): string | undefined {
  return TAILORDB_OPERATOR_NAMES.get(staticString(resolveValue(context, tuple.elements[1])) ?? "");
}

/** Whether a condition tuple holds for every logged-in user. */
function holdsForEveryLoggedIn(context: Rule.RuleContext, tuple: ConditionTuple): boolean {
  const [left, , right] = tuple.elements;
  const value = (node: AstNode | undefined): unknown => {
    if (node === undefined) return null;
    const side = operand(context, node);
    if (side.kind === "user") return { user: side.key };
    const resolved = resolveValue(context, node);
    const elements = literalElements(resolved)?.map((element) =>
      staticBoolean(resolveValue(context, element)),
    );
    if (elements === undefined) return staticBoolean(resolved);
    return elements.includes(null) ? null : elements;
  };
  const name = operatorName(context, tuple);
  const [leftValue, rightValue] = [value(left), value(right)];
  if (
    typeof leftValue === "boolean" &&
    typeof rightValue === "boolean" &&
    (name === "eq" || name === "ne")
  ) {
    return (leftValue === rightValue) === (name === "eq");
  }
  return loggedInValue([leftValue, name, rightValue]) === true;
}

/** The condition tuples and the `permit` of an entry; null when the entry cannot be read. */
function readEntry(
  context: Rule.RuleContext,
  entry: AstNode,
): { tuples: ConditionTuple[]; complete: boolean; permit: boolean | null } | null {
  if (entry.type !== "ArrayExpression") {
    const properties = literalProperties(entry);
    if (properties === null) return null;
    const conditions = resolveValue(context, namedProperty(properties, "conditions")?.value);
    const elements = literalElements(conditions);
    const permit = namedProperty(properties, "permit");
    return {
      ...(conditions && elements !== null
        ? conditionTuples(context, conditions, elements, TAILORDB_OPERATORS)
        : { tuples: [], complete: false }),
      permit: permit === null ? false : policyPermit(context, entry),
    };
  }
  const elements = literalElements(entry);
  if (elements === null) return null;
  const isSingle = staticString(resolveValue(context, elements[1])) !== null;
  const last = isSingle ? elements[3] : elements.at(-1);
  const permit = staticBoolean(resolveValue(context, last));
  const conditions = permit === null ? elements : elements.slice(0, -1);
  return {
    ...conditionTuples(context, entry, conditions, TAILORDB_OPERATORS),
    permit: permit ?? true,
  };
}

/** Whether a condition tuple is an owner check: the targeted record `!=` the user. */
function isOwnerCheck(context: Rule.RuleContext, tuple: ConditionTuple): boolean {
  const readsRecord = (side: AstNode) => {
    const value = resolveValue(context, side);
    return TARGET_RECORD_OPERANDS.some((key) => literalProperty(value, key) !== null);
  };
  return (
    operatorName(context, tuple) === "ne" &&
    tuple.elements.some((side) => operand(context, side).kind === "user") &&
    tuple.elements.some(readsRecord)
  );
}

/** The `permit` of an entry whose conditions each pass `applies`; null for any other entry. */
function entryPermit(
  context: Rule.RuleContext,
  entry: AstNode,
  applies: (tuple: ConditionTuple) => boolean,
): boolean | null {
  const read = readEntry(context, entry);
  if (read === null || !read.complete) return null;
  return read.tuples.every(applies) ? read.permit : null;
}

/** The `permit` of an entry that applies to every logged-in user; null for any other entry. */
function loggedInPermit(context: Rule.RuleContext, entry: AstNode): boolean | null {
  return entryPermit(context, entry, (tuple) => holdsForEveryLoggedIn(context, tuple));
}

/** Whether a record permission lets every logged-in user take an action on any record. */
function isOpenToLoggedIn(
  context: Rule.RuleContext,
  permission: AstNode | null | undefined,
  action: WriteAction,
): boolean {
  const list = literalProperty(resolveValue(context, permission), action);
  const entries = listEntries(context, list?.value);
  const limitsEveryLoggedIn = (entry: AstNode) =>
    entryPermit(
      context,
      entry,
      (tuple) => holdsForEveryLoggedIn(context, tuple) || isOwnerCheck(context, tuple),
    ) === false;
  return (
    !entries.some(limitsEveryLoggedIn) &&
    entries.some((entry) => loggedInPermit(context, entry) === true)
  );
}

/** The write actions a GraphQL entry names. */
function gqlWriteActions(context: Rule.RuleContext, entry: AstNode): string[] {
  const actions = resolveValue(context, objectProperty(entry, "actions")?.value);
  if (staticString(actions) === "all") return GQL_WRITE_ACTIONS;
  const names = literalElements(actions)?.map((element) =>
    staticString(resolveValue(context, element)),
  );
  return GQL_WRITE_ACTIONS.filter((action) => names?.includes(action));
}

/** Whether a table's `.features()` leaves a GraphQL write on; false when it cannot be read. */
function isGqlOperationOn(
  context: Rule.RuleContext,
  features: AstCallExpression | undefined,
  action: WriteAction,
): boolean {
  if (features === undefined) return true;
  const options = literalProperties(resolveValue(context, features.arguments[0]));
  if (options === null) return false;
  const property = namedProperty(options, "gqlOperations");
  if (property === null) return true;
  const operations = literalProperties(resolveValue(context, property.value));
  if (operations === null) return false;
  const enabled = namedProperty(operations, action);
  return enabled === null || staticBoolean(resolveValue(context, enabled.value)) === true;
}

/** The writes of a GraphQL entry that the table's record permission also opens. */
function openTableWrites(
  context: Rule.RuleContext,
  gqlPermission: AstCallExpression,
  writes: readonly WriteAction[],
): WriteAction[] {
  const calls = chainCalls(outermostCall(gqlPermission), (node) => resolveValue(context, node));
  const call = (name: string) => calls.find((candidate) => methodName(candidate) === name);
  const permission = call("permission")?.arguments[0];
  const features = call("features");
  return writes.filter(
    (action) =>
      isOpenToLoggedIn(context, permission, action) && isGqlOperationOn(context, features, action),
  );
}

function exportedValues(program: AstProgram): AstNode[] {
  return program.body.flatMap((statement): AstNode[] => {
    if (statement.type === "ExportDefaultDeclaration") {
      const { declaration } = statement;
      return declaration.type === "ClassDeclaration" || declaration.type === "FunctionDeclaration"
        ? []
        : [declaration];
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.source) return [];
    if (statement.declaration?.type === "VariableDeclaration") {
      return statement.declaration.declarations.flatMap(({ init }) => init ?? []);
    }
    return statement.specifiers.map(({ local }) => local);
  });
}

function isRecordPermission(node: AstNode): boolean {
  return RECORD_ACTIONS.every((action) => objectProperty(node, action) !== null);
}

function isGqlPermission(context: Rule.RuleContext, node: AstNode): boolean {
  const entries = listEntries(context, node);
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        objectProperty(entry, "conditions") !== null && objectProperty(entry, "actions") !== null,
    )
  );
}

const ACTION_LIST = new Intl.ListFormat("en", { type: "conjunction" });

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow permission settings that grant access unconditionally, or GraphQL writes to every logged-in user.",
    },
    messages: {
      unsafeConstant:
        "{{name}} grants access unconditionally; define restrictive permission conditions instead.",
      unconditionalEntry:
        "This permission entry permits access without any conditions; add conditions or remove it.",
      loggedInWrite:
        "This GraphQL permission entry and the record permission let every logged-in user {{actions}} any record; limit this entry, or the record permission's allow entry, to the users who may, since a deny entry stops only what its conditions match.",
      sharedLoggedInWrite:
        "This GraphQL permission entry lets every logged-in user {{actions}} any record of a table that uses it, unless the table's `.permission()` limits them; limit this entry to the users who may, since a deny entry stops only what its conditions match.",
    },
    schema: [],
  },
  create(context) {
    const imports = configureImportTracker(context);
    const calls: AstCallExpression[] = [];
    const identifiers = new Set<IdentifierNode>();
    const members: MemberExpressionNode[] = [];

    return {
      ImportDeclaration: (node) => imports.track(node),
      CallExpression: (node) => calls.push(node),
      Identifier: (node) => identifiers.add(node),
      MemberExpression: (node) => {
        if (UNSAFE_CONSTANTS.has(memberName(node) ?? "")) members.push(node);
      },
      "Program:exit"(program) {
        const reported = new Set<AstNode>();
        const reportUnconditional = (node: AstNode) => {
          for (const entry of permissionEntries(context, node)) {
            if (reported.has(entry) || !isUnconditionalEntry(context, entry)) continue;
            reported.add(entry);
            context.report({ node: entry as Rule.Node, messageId: "unconditionalEntry" });
          }
        };
        const reportLoggedInWrites = (
          node: AstNode,
          messageId: "loggedInWrite" | "sharedLoggedInWrite",
          openWrites: (writes: readonly WriteAction[]) => readonly WriteAction[],
        ) => {
          const entries = listEntries(context, node);
          const denied = new Set(
            entries
              .filter((entry) => loggedInPermit(context, entry) === false)
              .flatMap((entry) => gqlWriteActions(context, entry)),
          );
          for (const entry of entries) {
            if (reported.has(entry) || loggedInPermit(context, entry) !== true) continue;
            const permitted = gqlWriteActions(context, entry).filter((name) => !denied.has(name));
            const writes = openWrites(
              WRITE_ACTIONS.filter(
                (action) =>
                  permitted.includes(action) ||
                  (action !== "delete" && permitted.includes("bulkUpsert")),
              ),
            );
            if (writes.length === 0) continue;
            reported.add(entry);
            const actions = ACTION_LIST.format(writes);
            context.report({ node: entry as Rule.Node, messageId, data: { actions } });
          }
        };

        for (const node of identifiers) {
          const name = imports.importedName(node);
          if (name === null || !UNSAFE_CONSTANTS.has(name) || !isValueReference(node)) {
            continue;
          }
          context.report({ node, messageId: "unsafeConstant", data: { name } });
        }
        for (const node of members) {
          if (!imports.isNamespace(unwrapExpression(node.object))) continue;
          const name = memberName(node);
          if (name === null) continue;
          context.report({ node, messageId: "unsafeConstant", data: { name } });
        }
        for (const call of calls) {
          const permission = permissionArgument(context, imports, call);
          if (permission === null) continue;
          reportUnconditional(permission);
          if (methodName(call) === "gqlPermission") {
            reportLoggedInWrites(permission, "loggedInWrite", (writes) =>
              openTableWrites(context, call, writes),
            );
          }
        }
        for (const exported of exportedValues(program)) {
          const value = resolveValue(context, exported);
          if (value === null || value === undefined) continue;
          if (isGqlPermission(context, value)) {
            reportUnconditional(value);
            reportLoggedInWrites(value, "sharedLoggedInWrite", (writes) => writes);
          } else if (isRecordPermission(value)) {
            reportUnconditional(value);
          }
        }
      },
    };
  },
} satisfies Rule.RuleModule;

export default rule;
