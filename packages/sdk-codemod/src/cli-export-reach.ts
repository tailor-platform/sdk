import { callArguments, literalText, objectEntries, stringValue } from "./ast-grep-helpers";
import type { SgNode } from "@ast-grep/napi";

export const CLI_MODULE = "@tailor-platform/sdk/cli";

const BLOCK_KINDS: ReadonlySet<string> = new Set(["program", "statement_block"]);
const NAME_KINDS = [
  "identifier",
  "property_identifier",
  "shorthand_property_identifier_pattern",
  "string_fragment",
];
const EXPORT_KEY_KINDS: ReadonlySet<string> = new Set([
  "property_identifier",
  "shorthand_property_identifier_pattern",
  "string",
]);
const DECLARING_PARENT_KINDS: ReadonlySet<string> = new Set([
  "variable_declarator",
  "function_declaration",
  "required_parameter",
  "optional_parameter",
  "arrow_function",
  "pair_pattern",
]);

/**
 * The statement of the enclosing block that holds `node`.
 * @param node - Any node
 * @returns The outermost ancestor whose parent is the program or a block
 */
export function enclosingStatement(node: SgNode): SgNode {
  let current = node;
  let parent = current.parent();
  while (parent && !BLOCK_KINDS.has(String(parent.kind()))) {
    current = parent;
    parent = current.parent();
  }
  return current;
}

/**
 * The statements that re-export any of `names` from the CLI module, or the whole module.
 * @param root - Parsed file
 * @param names - Exports of the module
 * @returns `export { name } from`, `export *`, and `export * as` statements of the module
 */
export function cliReExports(root: SgNode, names: ReadonlySet<string>): SgNode[] {
  return root.findAll({ rule: { kind: "export_statement" } }).filter((statement) => {
    if (stringValue(statement.field("source")) !== CLI_MODULE) return false;
    const clause = statement.children().find((child) => child.kind() === "export_clause");
    if (!clause) return true;
    return clause
      .findAll({ rule: { kind: "export_specifier" } })
      .some((spec) => names.has(spec.field("name")?.text() ?? ""));
  });
}

/**
 * The `import()` and `require()` calls that load the CLI module.
 * @param root - Parsed file
 * @returns Each `import(...)` or `require(...)` call whose first argument names the module
 */
export function cliModuleLoads(root: SgNode): SgNode[] {
  return root.findAll({ rule: { kind: "call_expression" } }).filter((call) => {
    const callee = call.children()[0];
    const loads = callee?.kind() === "import" || callee?.text() === "require";
    return loads && literalText(callArguments(call)[0]) === CLI_MODULE;
  });
}

/**
 * Whether a load of the CLI module is destructured at once, taking none of `names`.
 * @param load - An `import()` or `require()` call
 * @param names - Exports of the module
 * @returns False when the pattern takes one of them, or has a rest element or a computed key
 */
export function takesOnlyOtherExports(load: SgNode, names: ReadonlySet<string>): boolean {
  const parent = load.parent();
  const declarator = parent?.kind() === "await_expression" ? parent.parent() : parent;
  const pattern = declarator?.kind() === "variable_declarator" ? declarator.field("name") : null;
  if (pattern?.kind() !== "object_pattern") return false;
  return objectEntries(pattern).every((entry) => {
    const key = entry.field("key") ?? entry.field("left") ?? entry;
    return EXPORT_KEY_KINDS.has(String(key.kind())) && !names.has(stringValue(key)!);
  });
}

/**
 * Whether the file names any of `names`, as a binding, a property, or a string.
 * @param root - Parsed file
 * @param names - Names to look for
 * @returns True when one appears
 */
export function namesAny(root: SgNode, names: ReadonlySet<string>): boolean {
  const pattern = `^(?:${[...names].join("|")})$`;
  return (
    root.find({ rule: { any: NAME_KINDS.map((kind) => ({ kind, regex: pattern })) } }) !== null
  );
}

function declares(reference: SgNode): boolean {
  const parent = reference.parent();
  if (!parent || !DECLARING_PARENT_KINDS.has(String(parent.kind()))) return false;
  const name =
    parent.field("name") ??
    parent.field("pattern") ??
    parent.field("parameter") ??
    parent.field("value");
  return name?.id() === reference.id();
}

/**
 * The identifiers and shorthand properties that name any of `names`.
 * @param root - Parsed file
 * @param names - Names to look for
 * @returns Each node that names one, declarations included
 */
export function referencesTo(root: SgNode, names: ReadonlySet<string>): SgNode[] {
  const pattern = `^(?:${[...names].map((name) => name.replaceAll("$", "\\$")).join("|")})$`;
  return root.findAll({
    rule: {
      any: ["identifier", "shorthand_property_identifier"].map((kind) => ({
        kind,
        regex: pattern,
      })),
    },
  });
}

/**
 * The references to `names` other than the declarations of those names, the uses `isFollowed`
 * accepts, and uses in types (`typeof name`).
 * @param root - Parsed file
 * @param names - Local names of the bindings
 * @param isFollowed - Whether the caller follows a reference, such as a call it handles
 * @returns The references the caller cannot follow
 */
export function unfollowedReferences(
  root: SgNode,
  names: ReadonlySet<string>,
  isFollowed: (reference: SgNode) => boolean,
): SgNode[] {
  return referencesTo(root, names).filter(
    (reference) =>
      !declares(reference) &&
      !reference.inside({ rule: { kind: "type_query" } }) &&
      !reference.inside({ rule: { kind: "import_statement" } }) &&
      !isFollowed(reference),
  );
}
