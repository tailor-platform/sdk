import { stringValue } from "./ast-grep-helpers";
import type { SgNode } from "@ast-grep/napi";

export const CLI_MODULE = "@tailor-platform/sdk/cli";

const BLOCK_KINDS: ReadonlySet<string> = new Set(["program", "statement_block"]);
const NAME_KINDS = ["identifier", "property_identifier", "string_fragment"];
const DECLARING_PARENT_KINDS: ReadonlySet<string> = new Set([
  "variable_declarator",
  "function_declaration",
  "required_parameter",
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

function moduleName(node: SgNode | undefined): string | null {
  if (node?.kind() === "string") return stringValue(node);
  if (node?.kind() === "template_string") return node.text().slice(1, -1);
  return null;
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
 * The `import()` calls that load the CLI module.
 * @param root - Parsed file
 * @returns Each `import(...)` call whose first argument names the module
 */
export function cliDynamicImports(root: SgNode): SgNode[] {
  return root.findAll({ rule: { kind: "call_expression" } }).filter((call) => {
    if (call.children()[0]?.kind() !== "import") return false;
    const first = call
      .field("arguments")
      ?.children()
      .find((child) => child.isNamed() && child.kind() !== "comment");
    return moduleName(first) === CLI_MODULE;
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
  const name = parent.field("name") ?? parent.field("pattern") ?? parent.field("value");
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
