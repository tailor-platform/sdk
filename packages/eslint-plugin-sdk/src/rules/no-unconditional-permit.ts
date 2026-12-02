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
import { conditionTuples, operand, policyPermit } from "../lib/resolver-permission.js";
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
const WRITE_ACTIONS = ["create", "update", "delete"] as const;
const BULK_UPSERT_ACTIONS = ["create", "update"] as const;
type WriteAction = (typeof WRITE_ACTIONS)[number];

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

/** Whether the conditions, if any, only require the user to be logged in. */
function isLoggedInOnly(
  context: Rule.RuleContext,
  node: AstNode,
  elements: readonly AstNode[],
): boolean {
  const { tuples, complete } = conditionTuples(context, node, elements);
  return (
    complete &&
    tuples.every(({ elements: [left, operator, right] }) => {
      if (left === undefined || operator === undefined || right === undefined) return false;
      const expected = staticString(resolveValue(context, operator)) === "=";
      return [
        [left, right],
        [right, left],
      ].some(([user, value]) => {
        if (user === undefined || value === undefined) return false;
        const userOperand = operand(context, user);
        return (
          userOperand.kind === "user" &&
          userOperand.key === "_loggedIn" &&
          staticBoolean(resolveValue(context, value)) === expected
        );
      });
    })
  );
}

function isLoggedInOnlyObjectEntry(context: Rule.RuleContext, entry: AstNode): boolean {
  const conditions = resolveValue(context, objectProperty(entry, "conditions")?.value);
  const elements = literalElements(conditions);
  return (
    conditions !== null &&
    conditions !== undefined &&
    elements !== null &&
    policyPermit(context, entry) === true &&
    isLoggedInOnly(context, conditions, elements)
  );
}

function isLoggedInOnlyShorthandEntry(
  context: Rule.RuleContext,
  entry: AstArrayExpression,
): boolean {
  const elements = literalElements(entry);
  if (elements === null) return false;
  const operator = staticString(resolveValue(context, elements[1]));
  const last = staticBoolean(resolveValue(context, elements.at(-1)));
  const length = operator !== null ? 3 : elements.length - (last === null ? 0 : 1);
  if (elements.length > length && last !== true) return false;
  return isLoggedInOnly(context, entry, elements.slice(0, length));
}

/** Whether an entry denies; an object entry without `permit` does, unlike the shorthand form. */
function isDenyEntry(context: Rule.RuleContext, entry: AstNode): boolean {
  if (entry.type === "ArrayExpression") {
    const last = literalElements(entry)?.at(-1);
    return staticBoolean(resolveValue(context, last)) === false;
  }
  const properties = literalProperties(entry);
  if (properties === null) return false;
  return namedProperty(properties, "permit") === null || policyPermit(context, entry) === false;
}

/** Whether a record permission lets every logged-in user take an action. */
function isOpenToLoggedIn(
  context: Rule.RuleContext,
  permission: AstNode | null | undefined,
  action: WriteAction,
): boolean {
  const list = literalProperty(resolveValue(context, permission), action);
  const entries = listEntries(context, list?.value);
  if (entries.some((entry) => isDenyEntry(context, entry))) return false;
  return entries.some((entry) =>
    entry.type === "ArrayExpression"
      ? isLoggedInOnlyShorthandEntry(context, entry)
      : isLoggedInOnlyObjectEntry(context, entry),
  );
}

function writeActions(context: Rule.RuleContext, entry: AstNode): WriteAction[] {
  const actions = resolveValue(context, objectProperty(entry, "actions")?.value);
  if (staticString(actions) === "all") return [...WRITE_ACTIONS];
  const names = new Set(
    literalElements(actions)?.map((element) => staticString(resolveValue(context, element))),
  );
  return WRITE_ACTIONS.filter(
    (action) =>
      names.has(action) ||
      (names.has("bulkUpsert") && BULK_UPSERT_ACTIONS.some((bulk) => bulk === action)),
  );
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

/** The writes a table's GraphQL entries open to every logged-in user at both permission levels. */
function openTableWrites(
  context: Rule.RuleContext,
  gqlPermission: AstCallExpression,
  entry: AstNode,
): WriteAction[] {
  const calls = chainCalls(outermostCall(gqlPermission), (node) => resolveValue(context, node));
  const call = (name: string) => calls.find((candidate) => methodName(candidate) === name);
  const permission = call("permission")?.arguments[0];
  const features = call("features");
  return writeActions(context, entry).filter(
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
        "This GraphQL permission entry and the record permission let every logged-in user {{actions}} any record; limit one of them to the users who may.",
      sharedLoggedInWrite:
        "This GraphQL permission entry lets every logged-in user {{actions}} any record of a table that uses it, unless the table's `.permission()` limits them; add a condition on the users who may.",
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
          openWrites: (entry: AstNode) => WriteAction[],
        ) => {
          const entries = listEntries(context, node);
          const denied = new Set(
            entries
              .filter((entry) => isDenyEntry(context, entry))
              .flatMap((entry) => writeActions(context, entry)),
          );
          for (const entry of entries) {
            if (reported.has(entry) || !isLoggedInOnlyObjectEntry(context, entry)) continue;
            const writes = openWrites(entry).filter((action) => !denied.has(action));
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
            reportLoggedInWrites(permission, "loggedInWrite", (entry) =>
              openTableWrites(context, call, entry),
            );
          }
        }
        for (const exported of exportedValues(program)) {
          const value = resolveValue(context, exported);
          if (value === null || value === undefined) continue;
          if (isGqlPermission(context, value)) {
            reportUnconditional(value);
            reportLoggedInWrites(value, "sharedLoggedInWrite", (entry) =>
              writeActions(context, entry),
            );
          } else if (isRecordPermission(value)) {
            reportUnconditional(value);
          }
        }
      },
    };
  },
} satisfies Rule.RuleModule;

export default rule;
