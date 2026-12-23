import {
  entryKey,
  isShadowed,
  lineOf,
  objectEntries,
  pairValue,
  topLevelConst,
  unwrapExpression,
} from "./ast-grep-helpers";
import { lineIndent } from "./workspace-config/text";
import type { Edit, SgNode } from "@ast-grep/napi";

/**
 * The object literal an expression evaluates to, in place or through a top-level `const` of its file.
 * @param root - The file's root node
 * @param node - The expression
 * @returns The object literal, or null when the expression is anything else
 */
export function objectAt(root: SgNode, node: SgNode | null): SgNode | null {
  const value = unwrapExpression(node);
  const isName =
    value?.kind() === "identifier" || value?.kind() === "shorthand_property_identifier";
  if (isName && isShadowed(value)) return null;
  const object = isName ? unwrapExpression(topLevelConst(root, value.text())) : value;
  return object?.kind() === "object" ? object : null;
}

function spreadValue(entry: SgNode): SgNode | null {
  return entry.kind() === "spread_element" ? unwrapExpression(entry.children().at(-1)!) : null;
}

/**
 * The entries of an object literal, with those of a spread it can read in the spread's place.
 * @param root - The file's root node
 * @param object - The object literal
 * @returns The entries in source order
 */
export function entriesOf(root: SgNode, object: SgNode): SgNode[] {
  return objectEntries(object).flatMap((entry) => {
    const spread = objectAt(root, spreadValue(entry));
    return spread ? entriesOf(root, spread) : [entry];
  });
}

/** Whether an entry sets `key`, or is a spread or computed key that may. */
function maySet(root: SgNode, entry: SgNode, key: string): boolean {
  if (entryKey(entry) === key) return true;
  if (entry.kind() !== "spread_element") {
    return entry.children()[0]?.kind() === "computed_property_name";
  }
  const value = spreadValue(entry);
  const isAnd = value?.field("operator")?.text() === "&&";
  const branches =
    value?.kind() === "ternary_expression"
      ? [value.field("consequence"), value.field("alternative")]
      : [isAnd ? value!.field("right") : null];
  return branches.some((branch) => {
    const object = objectAt(root, branch);
    return !object || entriesOf(root, object).some((inner) => maySet(root, inner, key));
  });
}

/**
 * What an object literal gives a key.
 * @param root - The file's root node
 * @param object - The object literal
 * @param key - The key
 * @returns The last value it can read, and the last entry after that one that may set another
 */
export function optionOf(
  root: SgNode,
  object: SgNode,
  key: string,
): { value: SgNode | undefined; unread: SgNode | undefined } {
  const entries = entriesOf(root, object).filter((entry) => maySet(root, entry, key));
  const index = entries.findLastIndex((entry) => entryKey(entry) === key);
  const entry = entries[index];
  return { value: entry && (pairValue(entry) ?? entry), unread: entries.slice(index + 1).at(-1) };
}

/**
 * What surrounds an object literal: a call types it, a plain `const` widens its strings, and a
 * written type may refuse a new key.
 * @param object - The object literal
 * @returns The nearest of the three
 */
export function contextOf(object: SgNode): "call" | "const" | "type" {
  for (const parent of object.ancestors()) {
    if (parent.kind() === "arguments") return "call";
    if (parent.kind() === "satisfies_expression") return "type";
    if (parent.kind() === "variable_declarator") return parent.field("type") ? "type" : "const";
  }
  return "const";
}

/**
 * Add a property before the other entries of an object literal, so that a later spread still wins.
 * @param source - The object's file
 * @param object - The object literal
 * @param property - The property, such as `temporal: false`
 * @returns The edit
 */
export function addFirst(source: string, object: SgNode, property: string): Edit {
  const [first] = objectEntries(object);
  const at = object.range().start.index + 1;
  const insertedText = !first
    ? ` ${property} `
    : lineOf(first) === lineOf(object)
      ? ` ${property},`
      : `\n${lineIndent(source, first)}${property},`;
  return { startPos: at, endPos: at, insertedText };
}
