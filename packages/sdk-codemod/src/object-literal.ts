import {
  entryKey,
  isHidden,
  isShadowed,
  lineOf,
  literalText,
  mentionsOf,
  objectEntries,
  stringValue,
  topLevelConst,
  unwrapExpression,
  valueOrEntry,
} from "./ast-grep-helpers";
import { lineIndent } from "./workspace-config/text";
import type { Edit, SgNode } from "@ast-grep/napi";

/**
 * The value of the top-level `const` a name refers to.
 * @param root - The file's root node
 * @param name - The identifier or shorthand property
 * @returns The value, or null when the name refers to anything else
 */
export function constValue(root: SgNode, name: SgNode): SgNode | null {
  return isShadowed(name) ? null : topLevelConst(root, name.text());
}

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
  const object = isName ? unwrapExpression(constValue(root, value)) : value;
  return object?.kind() === "object" ? object : null;
}

function spreadValue(entry: SgNode): SgNode | null {
  return entry.kind() === "spread_element" ? unwrapExpression(entry.children().at(-1)!) : null;
}

/**
 * The entries of an object literal, with those of a spread it can read in the spread's place, and
 * without those a later entry of the same key replaces.
 * @param root - The file's root node
 * @param object - The object literal
 * @returns The entries in source order
 */
export function entriesOf(root: SgNode, object: SgNode): SgNode[] {
  const entries = objectEntries(object).flatMap((entry) => {
    const spread = objectAt(root, spreadValue(entry));
    return spread ? entriesOf(root, spread) : [entry];
  });
  return entries.filter((entry, index) => {
    const key = entryKey(entry);
    return key === null || !entries.slice(index + 1).some((later) => entryKey(later) === key);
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
  return { value: entry && valueOrEntry(entry), unread: entries.slice(index + 1).at(-1) };
}

/**
 * What surrounds a node: a call types it, a plain `const` widens its strings, and a written type
 * may refuse a new key.
 * @param node - An object literal, or a name to replace with one
 * @returns The nearest of the three
 */
export function contextOf(node: SgNode): "call" | "const" | "type" {
  for (const parent of node.ancestors()) {
    if (parent.kind() === "arguments") return "call";
    if (parent.kind() === "satisfies_expression") return "type";
    if (parent.kind() === "variable_declarator") return parent.field("type") ? "type" : "const";
  }
  return "const";
}

/** The declarator of the `const` whose value a node is part of, or null when it is part of a call. */
function holdingConst(node: SgNode): SgNode | null {
  const holder = node
    .ancestors()
    .find((parent) => parent.kind() === "arguments" || parent.kind() === "variable_declarator");
  return holder?.kind() === "variable_declarator" ? holder : null;
}

function readsOf(root: SgNode, declarator: SgNode): SgNode[] {
  const name = declarator.field("name")!;
  return mentionsOf(root, name.text()).filter(
    (mention) => mention.id() !== name.id() && isHidden(mention) === isHidden(name),
  );
}

/** Keys from an object inwards, null for one that cannot be read from the source. */
type KeyPath = Array<string | null>;

function mayBeSame(key: string | null, other: string | null): boolean {
  return key === null || other === null || key === other;
}

/** The keys that lead from the value of a declarator to a node in it, null for an array element. */
function pathTo(node: SgNode, declarator: SgNode): KeyPath {
  const ancestors = node.ancestors();
  const end = ancestors.findIndex((parent) => parent.id() === declarator.id());
  return [node, ...ancestors.slice(0, end)]
    .filter((parent) =>
      ["pair", "shorthand_property_identifier", "array"].includes(String(parent.kind())),
    )
    .map(entryKey)
    .toReversed();
}

/**
 * The key a member access reads from its object.
 * @param access - An `a.key` or `a["key"]` expression
 * @returns The key, or null when it cannot be read from the source
 */
export function accessedKey(access: SgNode): string | null {
  return access.field("property")?.text() ?? literalText(access.field("index"));
}

function destructuredKeys(pattern: SgNode): Array<string | null> {
  return objectEntries(pattern).map((entry) => {
    const name = entry.field("key") ?? entry.field("left") ?? entry;
    const isKnown = name.kind() !== "rest_pattern" && name.kind() !== "computed_property_name";
    return isKnown ? stringValue(name) : null;
  });
}

/** Whether a read of a `const` gives what lies at `path`, or an object around it, to other code; null when it reads no key. */
function takesOut(read: SgNode, path: KeyPath): boolean | null {
  let taken = read;
  let depth = 0;
  for (const parent of read.ancestors()) {
    if (unwrapExpression(parent)?.id() === taken.id()) continue;
    const pattern = parent.field("name");
    const keys =
      unwrapExpression(parent.field("object"))?.id() === taken.id()
        ? [accessedKey(parent)]
        : pattern?.kind() === "object_pattern"
          ? destructuredKeys(pattern)
          : null;
    if (!keys) break;
    if (depth === path.length || !keys.some((key) => mayBeSame(key, path[depth]!))) return false;
    taken = parent;
    depth += 1;
  }
  return depth > 0 || null;
}

/** Whether other code takes what lies at `inner` in a node out of a `const` that holds the node. */
function isTakenOut(root: SgNode, node: SgNode, inner: KeyPath = []): boolean {
  const declarator = holdingConst(node);
  if (!declarator) return false;
  const path = [...pathTo(node, declarator), ...inner];
  const end = declarator.range().end.index;
  return readsOf(root, declarator).some(
    (read) =>
      takesOut(read, path) ?? (read.range().start.index > end && isTakenOut(root, read, path)),
  );
}

/**
 * Where to add a property to the object an expression evaluates to. Other code that reads the `const`
 * that is this object does not get the property; code that reads a larger `const` around it may.
 * @param root - The file's root node
 * @param value - The expression, which `objectAt` can read
 * @param uses - Every expression whose object gets the property, `value` included
 * @returns The object literal; the name of its `const` when that is exported or read by code other than `uses`; or null when other code takes the object from a `const` around that place
 */
export function placeFor(root: SgNode, value: SgNode, uses: SgNode[]): SgNode | null {
  const written = unwrapExpression(value)!;
  const object = objectAt(root, value)!;
  const declarator = holdingConst(object);
  const isShared =
    declarator !== null &&
    (declarator.parent()?.parent()?.kind() === "export_statement" ||
      readsOf(root, declarator).some(
        (read) => !uses.some((use) => unwrapExpression(use)?.id() === read.id()),
      ));
  const place = isShared ? written : object;
  return isTakenOut(root, place) ? null : place;
}

/**
 * Add a property before the other entries of an object, so that a later spread still wins.
 * @param source - The object's file
 * @param place - The object literal, or the name of a `const` to copy with the property
 * @param property - The property, such as `temporal: false`
 * @returns The edit
 */
export function addFirst(source: string, place: SgNode, property: string): Edit {
  if (place.kind() !== "object") {
    const key = place.kind() === "shorthand_property_identifier" ? `${place.text()}: ` : "";
    return place.replace(`${key}{ ${property}, ...${place.text()} }`);
  }
  const [first] = objectEntries(place);
  const at = place.range().start.index + 1;
  const insertedText = !first
    ? ` ${property} `
    : lineOf(first) === lineOf(place)
      ? ` ${property},`
      : `\n${lineIndent(source, first)}${property},`;
  return { startPos: at, endPos: at, insertedText };
}
