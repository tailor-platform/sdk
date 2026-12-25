import { parse, Lang } from "@ast-grep/napi";
import type { Edit, SgNode } from "@ast-grep/napi";

const DECLARATION_KINDS = [
  "function_declaration",
  "function_expression",
  "class_declaration",
  "class",
  "enum_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "internal_module",
  "import_alias",
];

const SCOPE_KINDS: ReadonlySet<string> = new Set([
  "arrow_function",
  "function_declaration",
  "function_expression",
  "generator_function",
  "generator_function_declaration",
  "method_definition",
  "statement_block",
  "switch_body",
  "for_statement",
  "for_in_statement",
  "catch_clause",
]);

export interface ImportSpecifierNames {
  importedName: string;
  localName: string;
  typeOnly: boolean;
}

export interface ImportBinding {
  localName: string;
  importedName?: string;
  source: string;
  typeOnly: boolean;
}

export interface AddNamedImportEditOptions {
  importName: string;
  imports: SgNode[];
  insertionIndex: (root: SgNode, imports: SgNode[], source: string) => number;
  moduleName: string;
  root: SgNode;
  source: string;
}

function isBindingLeafKind(kind: ReturnType<SgNode["kind"]>): boolean {
  return (
    kind === "identifier" ||
    kind === "type_identifier" ||
    kind === "shorthand_property_identifier_pattern"
  );
}

function isBindingPatternKind(kind: ReturnType<SgNode["kind"]>): boolean {
  return (
    isBindingLeafKind(kind) ||
    kind === "object_pattern" ||
    kind === "array_pattern" ||
    kind === "rest_pattern"
  );
}

export function sourceLang(filePath: string, source: string): Lang {
  const lowerPath = filePath.toLowerCase();
  if (/\.(?:ts|mts|cts)$/u.test(lowerPath)) return Lang.TypeScript;
  if (/\.(?:tsx|jsx|js)$/u.test(lowerPath)) return Lang.Tsx;
  return source.includes("</") ? Lang.Tsx : Lang.TypeScript;
}

export function parseRoot(source: string, filePath: string): SgNode | null {
  try {
    return parse(sourceLang(filePath, source), source).root();
  } catch {
    return null;
  }
}

export function lineOf(node: SgNode): number {
  return node.range().start.line + 1;
}

export function excerptOf(node: SgNode): string {
  return node.text().split("\n", 1)[0]!.trim();
}

export function isInsideImportStatement(node: SgNode): boolean {
  let current = node.parent();
  while (current) {
    if (current.kind() === "import_statement") return true;
    current = current.parent();
  }
  return false;
}

export function callArgument(call: SgNode): SgNode | null {
  const values = callArguments(call);
  return values.length === 1 ? values[0]! : null;
}

/** The arguments of a call, comments left out. */
export function callArguments(call: SgNode): SgNode[] {
  const args = call.children().find((child) => child.kind() === "arguments");
  return args
    ? args.children().filter((child) => !["(", ")", ",", "comment"].includes(String(child.kind())))
    : [];
}

export function isCallee(node: SgNode): boolean {
  return node.parent()?.kind() === "call_expression";
}

export const EXPRESSION_WRAPPER_KINDS: ReadonlySet<string> = new Set([
  "parenthesized_expression",
  "satisfies_expression",
  "as_expression",
  "non_null_expression",
  "type_assertion",
]);

/** `node` without the parentheses, type assertions, `satisfies`, and `!` around it. */
export function unwrapExpression(node: SgNode | null): SgNode | null {
  let current = node;
  while (current && EXPRESSION_WRAPPER_KINDS.has(String(current.kind()))) {
    const named = current.children().filter((child) => child.isNamed());
    current = (current.kind() === "type_assertion" ? named.at(-1) : named[0]) ?? null;
  }
  return current;
}

export function pairValue(pair: SgNode): SgNode | null {
  const children = pair.children();
  const colonIndex = children.findIndex((child) => child.kind() === ":");
  if (colonIndex === -1) return null;
  return children.slice(colonIndex + 1).find((child) => child.kind() !== "comment") ?? null;
}

/** The value of an object entry, or the entry itself when it is not a pair. */
export function valueOrEntry(entry: SgNode): SgNode {
  return pairValue(entry) ?? entry;
}

const OBJECT_PUNCTUATION: ReadonlySet<string> = new Set(["{", "}", ",", "comment"]);
const ARRAY_PUNCTUATION: ReadonlySet<string> = new Set(["[", "]", ",", "comment"]);

/** The entries of an object literal: its pairs, shorthand properties, spreads, and methods. */
export function objectEntries(object: SgNode): SgNode[] {
  return object.children().filter((child) => !OBJECT_PUNCTUATION.has(String(child.kind())));
}

/** The elements of an array literal. */
export function arrayElements(array: SgNode): SgNode[] {
  return array.children().filter((child) => !ARRAY_PUNCTUATION.has(String(child.kind())));
}

/** The static key of an object entry, or null for a spread, a computed key, or a method. */
export function entryKey(entry: SgNode): string | null {
  if (entry.kind() === "shorthand_property_identifier") return entry.text();
  if (entry.kind() !== "pair") return null;
  const key = entry.children()[0];
  if (key?.kind() !== "property_identifier" && key?.kind() !== "string") return null;
  return stringValue(key);
}

/** The entries of an object literal whose every key is static, or null for any other node. */
export function staticEntries(node: SgNode | null | undefined): SgNode[] | null {
  if (node?.kind() !== "object") return null;
  const entries = objectEntries(node);
  return entries.every((entry) => entryKey(entry) !== null) ? entries : null;
}

/** Whether an object literal has a spread or a computed key, either of which may set any key. */
export function hasDynamicKey(object: SgNode): boolean {
  return objectEntries(object).some(
    (entry) =>
      entry.kind() === "spread_element" || entry.children()[0]?.kind() === "computed_property_name",
  );
}

/** The comma that separates `node` from the next element or entry, skipping comments. */
export function followingComma(node: SgNode): SgNode | null {
  const end = node.range().end.index;
  const next = node
    .parent()
    ?.children()
    .find((sibling) => sibling.range().start.index >= end && sibling.kind() !== "comment");
  return next?.kind() === "," ? next : null;
}

/** The value of a `const` declared at the top level of a file, exported or not. */
export function topLevelConst(root: SgNode, name: string): SgNode | null {
  for (const statement of root.children()) {
    const declaration =
      statement.kind() === "export_statement"
        ? statement.children().find((child) => child.kind() === "lexical_declaration")
        : statement.kind() === "lexical_declaration"
          ? statement
          : undefined;
    if (!declaration || !declaration.children().some((child) => child.text() === "const")) continue;
    for (const declarator of declaration.children()) {
      if (declarator.kind() !== "variable_declarator") continue;
      const children = declarator.children();
      if (children[0]?.kind() !== "identifier" || children[0].text() !== name) continue;
      const equals = children.findIndex((child) => child.kind() === "=");
      return equals === -1 ? null : (children[equals + 1] ?? null);
    }
  }
  return null;
}

/** Every identifier and shorthand property of a file with this name, its declaration included. */
export function mentionsOf(root: SgNode, name: string): SgNode[] {
  return root
    .findAll({
      rule: { any: [{ kind: "identifier" }, { kind: "shorthand_property_identifier" }] },
    })
    .filter((node) => node.text() === name);
}

export function lineStart(source: string, index: number): number {
  return source.lastIndexOf("\n", index - 1) + 1;
}

/** The indentation before `node`, or null when other code precedes it on its line. */
export function ownLineIndent(source: string, node: SgNode): string | null {
  const start = node.range().start.index;
  const indent = source.slice(lineStart(source, start), start);
  return /^[ \t]*$/u.test(indent) ? indent : null;
}

/** The range of `entry`'s whole line(s) with its trailing comma, or null when it shares a line. */
export function ownLineRange(source: string, entry: SgNode): { start: number; end: number } | null {
  if (ownLineIndent(source, entry) === null) return null;
  let end = entry.range().end.index;
  while (source[end] === " " || source[end] === "\t") end += 1;
  if (source[end] === ",") end += 1;
  while (source[end] === " " || source[end] === "\t") end += 1;
  if (source[end] === "\r") end += 1;
  if (source[end] !== "\n") return null;
  return { start: lineStart(source, entry.range().start.index), end: end + 1 };
}

/** The text of a string literal or a template literal without substitutions, else null. */
export function literalText(node: SgNode | null | undefined): string | null {
  if (!node) return null;
  if (node.kind() === "string") return node.text().slice(1, -1);
  if (node.kind() === "template_string") {
    if (node.children().some((child) => child.kind() === "template_substitution")) return null;
    return node.text().slice(1, -1);
  }
  return null;
}

export function stringValue(node: SgNode | null): string | null {
  return node?.text().replace(/^['"]|['"]$/g, "") ?? null;
}

export function importSource(importStmt: SgNode): string | null {
  return stringValue(importStmt.find({ rule: { kind: "string" } }) ?? null);
}

export function isTypeOnlyImport(importStmt: SgNode): boolean {
  return importStmt.children().some((child) => child.kind() === "type");
}

function namedImportsNode(importStmt: SgNode): SgNode | null {
  return importStmt.find({ rule: { kind: "named_imports" } }) ?? null;
}

export function importSpecNames(spec: SgNode): ImportSpecifierNames | null {
  const ids = spec.children().filter((child) => child.kind() === "identifier");
  if (ids.length === 0) return null;
  return {
    importedName: ids[0]!.text(),
    localName: ids[1]?.text() ?? ids[0]!.text(),
    typeOnly: spec.children().some((child) => child.kind() === "type"),
  };
}

export function findImportStatements(root: SgNode): SgNode[] {
  return root
    .findAll({ rule: { kind: "import_statement" } })
    .filter((stmt) => stmt.parent()?.kind() === "program")
    .toSorted((a, b) => a.range().start.index - b.range().start.index);
}

export function importBindings(importStmt: SgNode): ImportBinding[] {
  const source = importSource(importStmt);
  if (!source) return [];

  const requireClause = importStmt
    .children()
    .find((child) => child.kind() === "import_require_clause");
  if (requireClause) {
    const local = requireClause.children().find((child) => child.kind() === "identifier");
    return local ? [{ localName: local.text(), source, typeOnly: false }] : [];
  }

  const typeOnly = isTypeOnlyImport(importStmt);
  const clause = importStmt.children().find((child) => child.kind() === "import_clause");
  if (!clause) return [];

  const bindings: ImportBinding[] = [];
  for (const child of clause.children()) {
    if (child.kind() === "identifier") {
      bindings.push({ localName: child.text(), source, typeOnly });
      continue;
    }

    if (child.kind() === "namespace_import") {
      const local = child.children().find((grandchild) => grandchild.kind() === "identifier");
      if (local) bindings.push({ localName: local.text(), source, typeOnly });
      continue;
    }

    if (child.kind() !== "named_imports") continue;
    for (const spec of child.findAll({ rule: { kind: "import_specifier" } })) {
      const names = importSpecNames(spec);
      if (!names) continue;
      bindings.push({ ...names, source, typeOnly: typeOnly || names.typeOnly });
    }
  }

  return bindings;
}

export function buildAddNamedImportEdit(options: AddNamedImportEditOptions): Edit {
  const { importName, imports, insertionIndex, moduleName, root, source } = options;
  const existingImport =
    imports.find(
      (importStmt) =>
        importSource(importStmt) === moduleName &&
        !isTypeOnlyImport(importStmt) &&
        namedImportsNode(importStmt),
    ) ?? null;
  const namedImports = existingImport ? namedImportsNode(existingImport) : null;
  if (namedImports) {
    const specTexts = namedImports.findAll({ rule: { kind: "import_specifier" } }).map((spec) => {
      const names = importSpecNames(spec);
      return names?.importedName === importName && names.localName === importName
        ? importName
        : spec.text();
    });
    const nextSpecTexts = specTexts.includes(importName) ? specTexts : [...specTexts, importName];
    return namedImports.replace(`{ ${nextSpecTexts.join(", ")} }`);
  }

  const pos = insertionIndex(root, imports, source);
  const insertedText =
    pos === 0 || source[pos - 1] === "\n"
      ? `import { ${importName} } from "${moduleName}";\n\n`
      : `\nimport { ${importName} } from "${moduleName}";`;
  return { startPos: pos, endPos: pos, insertedText };
}

export function collectBindingNames(node: SgNode, names: Set<string>): void {
  if (isBindingLeafKind(node.kind())) {
    names.add(node.text());
    return;
  }

  for (const child of node.children()) {
    if (child.kind() === "property_identifier") continue;
    if (child.kind() === "=") break;
    collectBindingNames(child, names);
  }
}

export function firstDeclaratorChild(node: SgNode): SgNode | null {
  return node.children().find((child) => child.kind() !== "=") ?? null;
}

function collectDirectBindingChildren(node: SgNode, names: Set<string>): void {
  for (const child of node.children()) {
    if (child.kind() === "=") break;
    if (isBindingPatternKind(child.kind())) collectBindingNames(child, names);
  }
}

function collectParameters(root: SgNode, names: Set<string>): void {
  for (const param of root.findAll({
    rule: { any: [{ kind: "required_parameter" }, { kind: "optional_parameter" }] },
  })) {
    collectDirectBindingChildren(param, names);
  }
}

function collectDeclarationNames(root: SgNode, names: Set<string>): void {
  for (const decl of root.findAll({ rule: { any: DECLARATION_KINDS.map((kind) => ({ kind })) } })) {
    const name = decl
      .children()
      .find((child) => child.kind() === "identifier" || child.kind() === "type_identifier");
    if (name) names.add(name.text());
  }
}

function collectArrowParameters(root: SgNode, names: Set<string>): void {
  for (const arrow of root.findAll({ rule: { kind: "arrow_function" } })) {
    const children = arrow.children();
    const arrowIndex = children.findIndex((child) => child.kind() === "=>");
    if (arrowIndex === -1) continue;
    for (const child of children.slice(0, arrowIndex)) {
      if (child.kind() === "=") break;
      if (isBindingPatternKind(child.kind())) collectBindingNames(child, names);
    }
  }
}

function collectForInBindings(root: SgNode, names: Set<string>): void {
  for (const loop of root.findAll({ rule: { kind: "for_in_statement" } })) {
    const children = loop.children();
    const keywordIndex = children.findIndex(
      (child) => child.kind() === "in" || child.kind() === "of",
    );
    if (keywordIndex === -1) continue;
    for (const child of children.slice(0, keywordIndex)) {
      collectBindingNames(child, names);
    }
  }
}

export function localDeclarationNames(root: SgNode): Set<string> {
  const names = new Set<string>();

  for (const decl of root.findAll({ rule: { kind: "variable_declarator" } })) {
    const binding = firstDeclaratorChild(decl);
    if (binding) collectBindingNames(binding, names);
  }

  collectParameters(root, names);
  collectDeclarationNames(root, names);

  for (const catchClause of root.findAll({ rule: { kind: "catch_clause" } })) {
    collectDirectBindingChildren(catchClause, names);
  }

  collectArrowParameters(root, names);
  collectForInBindings(root, names);

  return names;
}

/**
 * Whether the outermost scope around an identifier declares its name anywhere in it, so that the
 * identifier may not read the top-level declaration of the name.
 */
export function isShadowed(identifier: SgNode): boolean {
  const scope = identifier
    .ancestors()
    .findLast((ancestor) => SCOPE_KINDS.has(String(ancestor.kind())));
  return scope !== undefined && localDeclarationNames(scope).has(identifier.text());
}

/** Whether a scope around an identifier declares its name, while no scope inside that one does. */
export function isHidden(identifier: SgNode): boolean {
  const isScope = (node: SgNode) => SCOPE_KINDS.has(String(node.kind()));
  const declares = (scope: SgNode) => localDeclarationNames(scope).has(identifier.text());
  return identifier.ancestors().some((scope) => {
    if (!isScope(scope) || !declares(scope)) return false;
    const nested = scope.findAll({ rule: { any: [...SCOPE_KINDS].map((kind) => ({ kind })) } });
    return !nested.some((inner) => inner.id() !== scope.id() && declares(inner));
  });
}
