import {
  callArguments,
  EXPRESSION_WRAPPER_KINDS,
  excerptOf,
  findImportStatements,
  followingComma,
  importSource,
  isCallee,
  isTypeOnlyImport,
  lineOf,
  localDeclarationNames,
  objectEntries,
  ownLineRange,
  pairValue,
  parseRoot,
  stringValue,
  unwrapExpression,
} from "../../../../src/ast-grep-helpers";
import {
  CLI_MODULE,
  cliModuleLoads,
  cliReExports,
  enclosingStatement,
  namesAny,
  referencesTo,
  takesOnlyOtherExports,
  unfollowedReferences,
} from "../../../../src/cli-export-reach";
import { hasOtherBindingNamed } from "../../../../src/plugin-export-bindings";
import type { LlmReviewFinding } from "../../../../src/types";
import type { Edit, SgNode } from "@ast-grep/napi";

const FUNCTIONS: ReadonlySet<string> = new Set(["deploy", "apply"]);
const OPTION_TYPES: ReadonlySet<string> = new Set([
  "DeployOptions",
  "ApplyOptions",
  "BuildOnlyDeployOptions",
]);
const REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ["yes", "confirm"],
  ["noValidate", "validate"],
  ["noCache", "cache"],
]);
const OPTION_NAMES: ReadonlySet<string> = new Set([
  ...REPLACEMENTS.keys(),
  ...REPLACEMENTS.values(),
]);
const CONFIG_PATH = "configPath";
const CONFIG_PATH_NAMES: ReadonlySet<string> = new Set([CONFIG_PATH]);
const LITERAL_KINDS: ReadonlySet<string> = new Set(["string", "template_string"]);
const BARE_OPERAND_KINDS: ReadonlySet<string> = new Set([
  "identifier",
  "member_expression",
  "subscript_expression",
  "call_expression",
  "parenthesized_expression",
  "unary_expression",
  "await_expression",
  "non_null_expression",
  "new_expression",
  "number",
  "string",
  "template_string",
  "null",
  "undefined",
  "this",
  "array",
]);

const HOW =
  "write `confirm: () => true` for `yes: true`, delete `yes: false`, and write `validate: !X` and `cache: !X` for `noValidate: X` and `noCache: X`";
const YES_NOT_LITERAL =
  "`yes` is removed in v3 in favor of `confirm`, and this `yes` is not written as `true` or `false`, so it was left as it is: pass `confirm: () => true` where its value is true, and leave both out where it is false.";
const UNSEEN_REMOVED =
  "`yes`, `noValidate`, and `noCache` are removed in v3, and v3 reads a `configPath` string as one path";
const UNSEEN_HOW = `${HOW}, and turn a \`configPath\` string that lists configs separated by commas into an array of the paths`;
const DYNAMIC_OBJECT = `This options object has a spread or a computed key, which may set \`yes\`, \`noValidate\`, \`noCache\`, or \`configPath\`, so its \`yes\`, \`noValidate\`, and \`noCache\` were left as they are; ${UNSEEN_REMOVED}: where it sets them, ${UNSEEN_HOW}.`;
const UNSEEN_OPTIONS = `This call passes options the codemod cannot see; ${UNSEEN_REMOVED}: where the options set them, ${UNSEEN_HOW}.`;
const RE_EXPORTED = `This re-exports \`deploy\` or \`apply\` of ${CLI_MODULE}, and the codemod does not follow calls through a re-export; ${UNSEEN_REMOVED}: where the modules importing it pass them, ${UNSEEN_HOW}.`;
const PASSED_ON = `This uses \`deploy\` or \`apply\` other than by calling it, so the codemod cannot see the options of the calls it reaches; ${UNSEEN_REMOVED}: where they pass them, ${UNSEEN_HOW}.`;
const CONFIG_PATH_HOW = "pass the configs it lists as an array, one path per element";
const CONFIG_PATH_BUILT = `v3 reads a \`configPath\` string as one path, and this \`configPath\` builds a string with a comma, so it was left as it is: ${CONFIG_PATH_HOW}.`;

function conflictMessage(name: string, replacement: string): string {
  return `\`${name}\` is removed in v3 in favor of \`${replacement}\`, which this object also sets, so \`${name}\` was left as it is: delete it, and keep in \`${replacement}\` the value this call should use.`;
}

function accessorMessage(name: string, replacement: string): string {
  return `\`${name}\` is removed in v3 in favor of \`${replacement}\`, and this object defines it as a method or accessor, so it was left as it is: ${HOW}.`;
}

function variableMessage(name: string): string {
  return `\`${name}\` holds these options and this file also uses it in another way, so its \`yes\`, \`noValidate\`, and \`noCache\` were left as they are; they are removed in v3: ${HOW}, and update the code that reads them from \`${name}\`.`;
}

function loadedMessage(load: SgNode): string {
  return `This loads ${CLI_MODULE} through \`${load.children()[0]?.text()}()\`, which the codemod does not follow; ${UNSEEN_REMOVED}: where the \`deploy()\` or \`apply()\` calls through it pass them, ${UNSEEN_HOW}.`;
}

function namespacePassedOnMessage(name: string): string {
  return `This uses the namespace \`${name}\` of ${CLI_MODULE} other than as \`${name}.member\`, so the codemod cannot see the options of the \`deploy()\` or \`apply()\` calls it reaches; ${UNSEEN_REMOVED}: where they pass them, ${UNSEEN_HOW}.`;
}

function configPathVariableMessage(name: string): string {
  return `\`${name}\` holds these options and this file also uses it in another way, so its \`configPath\` was left as it is; v3 reads a \`configPath\` string as one path: ${CONFIG_PATH_HOW}, and update the code that reads \`configPath\` from \`${name}\`.`;
}

function spreadConfigPathMessage(name: string): string {
  return `\`${name}\` is spread into the options of \`deploy()\` or \`apply()\`, and this file exports it or also uses it in another way, so its \`configPath\` was left as it is; v3 reads a \`configPath\` string as one path: ${CONFIG_PATH_HOW}, and update the code that reads \`configPath\` from \`${name}\`.`;
}

function exportedMessage(name: string | null): string {
  return `${name ? `\`${name}\`` : "This object"} is exported, and this codemod rewrote its \`yes\`, \`noValidate\`, or \`noCache\` to \`confirm\`, \`validate\`, or \`cache\`: update the modules that read the old names from it.`;
}

function exportedConfigPathMessage(name: string | null): string {
  return `${name ? `\`${name}\`` : "This object"} is exported, and this codemod rewrote its \`configPath\` from a string listing configs separated by commas to an array: update the modules that read \`configPath\` from it as a string.`;
}

function shadowedMessage(name: string): string {
  return `This file binds \`${name}\` again, so the options of calls through it were left as they are; ${UNSEEN_REMOVED}: where a call reaches this import, ${UNSEEN_HOW}.`;
}

type Finding = { node: SgNode; message: string };
type Analysis = { edits: Edit[]; findings: Finding[]; exportedRewrites: Finding[] };

type CliBindings = {
  functions: Set<string>;
  types: Set<string>;
  namespaces: Set<string>;
  shadowed: { name: string; statement: SgNode; isNamespace: boolean }[];
};

function cliBindings(root: SgNode): CliBindings {
  const bindings: CliBindings = {
    functions: new Set(),
    types: new Set(),
    namespaces: new Set(),
    shadowed: [],
  };
  const declared = localDeclarationNames(root);
  for (const statement of findImportStatements(root)) {
    if (importSource(statement) !== CLI_MODULE) continue;
    for (const spec of statement.findAll({ rule: { kind: "import_specifier" } })) {
      const imported = spec.field("name")?.text();
      const local = spec.field("alias") ?? spec.field("name");
      if (!imported || !local) continue;
      if (OPTION_TYPES.has(imported)) bindings.types.add(local.text());
      if (!FUNCTIONS.has(imported) || isTypeOnlyImport(statement)) continue;
      if (hasOtherBindingNamed(root, local.text(), local.range().start.index)) {
        bindings.shadowed.push({ name: local.text(), statement, isNamespace: false });
      } else {
        bindings.functions.add(local.text());
      }
    }
    const namespaceKinds = [{ kind: "namespace_import" }, { kind: "import_require_clause" }];
    for (const namespace of statement.findAll({ rule: { any: namespaceKinds } })) {
      const name = namespace.find({ rule: { kind: "identifier" } })?.text();
      if (!name) continue;
      if (declared.has(name)) bindings.shadowed.push({ name, statement, isNamespace: true });
      else bindings.namespaces.add(name);
    }
  }
  return bindings;
}

function callsTo(root: SgNode, matches: (callee: SgNode) => boolean): SgNode[] {
  return root.findAll({ rule: { kind: "call_expression" } }).filter((call) => {
    const callee = call.field("function");
    return callee !== null && matches(callee);
  });
}

function isTargetCallee(callee: SgNode, bindings: CliBindings): boolean {
  if (callee.kind() === "identifier") return bindings.functions.has(callee.text());
  if (callee.kind() !== "member_expression") return false;
  const object = callee.field("object");
  const property = callee.field("property");
  return (
    object?.kind() === "identifier" &&
    bindings.namespaces.has(object.text()) &&
    FUNCTIONS.has(property?.text() ?? "")
  );
}

function isOptionType(type: SgNode | null | undefined, bindings: CliBindings): boolean {
  if (type?.kind() === "type_identifier") return bindings.types.has(type.text());
  if (type?.kind() !== "nested_type_identifier") return false;
  const children = type.children();
  return (
    bindings.namespaces.has(children[0]?.text() ?? "") &&
    OPTION_TYPES.has(children.at(-1)?.text() ?? "")
  );
}

function firstArgument(call: SgNode): SgNode | null {
  return callArguments(call)[0] ?? null;
}

function unwrapObject(node: SgNode | null): SgNode | null {
  const inner = unwrapExpression(node);
  return inner?.kind() === "object" ? inner : null;
}

/** The object literal a `const` holds, when it is the file's only binding of that name. */
function constObject(root: SgNode, name: string): { object: SgNode; variable: SgNode } | null {
  const declarators = root
    .findAll({ rule: { kind: "variable_declarator" } })
    .filter(
      (decl) => decl.field("name")?.kind() === "identifier" && decl.field("name")?.text() === name,
    );
  if (declarators.length !== 1) return null;
  const declarator = declarators[0]!;
  const variable = declarator.field("name")!;
  if (declarator.parent()?.children()[0]?.kind() !== "const") return null;
  if (hasOtherBindingNamed(root, name, variable.range().start.index)) return null;
  const object = unwrapObject(declarator.field("value"));
  return object ? { object, variable } : null;
}

type EntryName = { name: string } | { dynamic: true };

function entryName(entry: SgNode): EntryName {
  const kind = entry.kind();
  if (kind === "shorthand_property_identifier") return { name: entry.text() };
  if (kind === "spread_element") return { dynamic: true };
  const key =
    kind === "pair"
      ? entry.field("key")
      : entry
          .children()
          .find((child) =>
            ["property_identifier", "string", "number", "computed_property_name"].includes(
              String(child.kind()),
            ),
          );
  if (!key || key.kind() === "computed_property_name") return { dynamic: true };
  return { name: key.kind() === "string" ? stringValue(key)! : key.text() };
}

const EXPORT_KINDS: ReadonlySet<string> = new Set(["export_specifier", "export_statement"]);

/** Whether another module can import `variable`: an `export` declares or names it. */
function isExported(root: SgNode, variable: SgNode): boolean {
  if (variable.parent()?.parent()?.parent()?.kind() === "export_statement") return true;
  return referencesTo(root, new Set([variable.text()])).some((reference) =>
    EXPORT_KINDS.has(String(reference.parent()?.kind())),
  );
}

const CARRIER_KINDS: ReadonlySet<string> = new Set([
  ...EXPRESSION_WRAPPER_KINDS,
  "object",
  "pair",
  "array",
  "spread_element",
]);

/**
 * Whether another module can import the value of `node`: an `export` names it, or it is the
 * value, through wrappers, object and array literals, and spreads, of an `export default` or of
 * an exported variable.
 */
function leavesModule(root: SgNode, node: SgNode): boolean {
  let current = node;
  let parent = current.parent();
  while (parent && CARRIER_KINDS.has(String(parent.kind()))) {
    current = parent;
    parent = current.parent();
  }
  if (EXPORT_KINDS.has(String(parent?.kind()))) return true;
  if (parent?.kind() !== "variable_declarator") return false;
  const name = parent.field("name");
  return name?.kind() === "identifier" && isExported(root, name);
}

/** The `const` object literal a spread names, when it is the file's only binding of that name. */
function spreadSource(root: SgNode, spread: SgNode): { object: SgNode; variable: SgNode } | null {
  if (spread.kind() !== "spread_element") return null;
  const argument = spread.children().find((child) => child.isNamed());
  return argument?.kind() === "identifier" ? constObject(root, argument.text()) : null;
}

/**
 * A spread of a `const` object literal that no other module can import, whose keys are all
 * static and none an option this codemod renames or writes, and that the file uses only in
 * spreads, as the options of a call it rewrites, in types, and to read or write other keys.
 */
function isPlainSpread(root: SgNode, spread: SgNode, optionArgumentStarts: Set<number>): boolean {
  const source = spreadSource(root, spread);
  return (
    source !== null &&
    !isExported(root, source.variable) &&
    usedOnlyAsOptions(
      root,
      source.variable,
      optionArgumentStarts,
      OPTION_NAMES,
      SPREAD_SOURCE_PARENTS,
    ) &&
    objectEntries(source.object).every((entry) => {
      const name = entryName(entry);
      return "name" in name && !OPTION_NAMES.has(name.name);
    })
  );
}

const OPTIONS_PARENTS: ReadonlySet<string> = new Set([...EXPORT_KINDS, "type_query"]);
const SPREAD_SOURCE_PARENTS: ReadonlySet<string> = new Set([...OPTIONS_PARENTS, "spread_element"]);

/**
 * Whether the file reads `variable` only as options of a call it rewrites, for keys other than
 * `optionNames`, or directly under one of `allowedParents`.
 */
function usedOnlyAsOptions(
  root: SgNode,
  variable: SgNode,
  optionArgumentStarts: Set<number>,
  optionNames: ReadonlySet<string>,
  allowedParents = OPTIONS_PARENTS,
): boolean {
  const name = variable.text();
  const declaredAt = variable.range().start.index;
  return referencesTo(root, new Set([name])).every((reference) => {
    const start = reference.range().start.index;
    if (start === declaredAt || optionArgumentStarts.has(start)) return true;
    const parent = reference.parent();
    if (parent?.kind() === "member_expression") {
      return !optionNames.has(parent.field("property")?.text() ?? "");
    }
    return allowedParents.has(String(parent?.kind()));
  });
}

function negated(value: SgNode): string {
  if (value.kind() === "true") return "false";
  if (value.kind() === "false") return "true";
  return BARE_OPERAND_KINDS.has(String(value.kind())) ? `!${value.text()}` : `!(${value.text()})`;
}

function removalEdit(source: string, object: SgNode, entry: SgNode): Edit {
  const entries = objectEntries(object);
  if (entries.length === 1 && !object.children().some((child) => child.kind() === "comment")) {
    return object.replace("{}");
  }
  const line = ownLineRange(source, entry);
  if (line) return { startPos: line.start, endPos: line.end, insertedText: "" };
  const comma = followingComma(entry);
  if (comma) {
    let end = comma.range().end.index;
    while (source[end] === " " || source[end] === "\t") end += 1;
    return { startPos: entry.range().start.index, endPos: end, insertedText: "" };
  }
  const siblings = object.children().filter((child) => child.kind() !== "comment");
  const previous = siblings[siblings.findIndex((child) => child.id() === entry.id()) - 1];
  const start = previous?.kind() === "," ? previous.range().start.index : entry.range().start.index;
  return { startPos: start, endPos: entry.range().end.index, insertedText: "" };
}

type EntryAnalysis = { edits: Edit[]; findings: Finding[] };

function renameEdits(entry: SgNode, name: string, replacement: string): EntryAnalysis {
  if (entry.kind() === "method_definition") {
    return { edits: [], findings: [{ node: entry, message: accessorMessage(name, replacement) }] };
  }
  if (entry.kind() === "shorthand_property_identifier") {
    return name === "yes"
      ? { edits: [], findings: [{ node: entry, message: YES_NOT_LITERAL }] }
      : { edits: [entry.replace(`${replacement}: !${name}`)], findings: [] };
  }
  const key = entry.field("key");
  const value = pairValue(entry);
  if (!key || !value) return { edits: [], findings: [] };
  if (name !== "yes") {
    return { edits: [key.replace(replacement), value.replace(negated(value))], findings: [] };
  }
  return value.kind() === "true"
    ? { edits: [key.replace(replacement), value.replace("() => true")], findings: [] }
    : { edits: [], findings: [{ node: entry, message: YES_NOT_LITERAL }] };
}

type NamedEntry = { entry: SgNode; name: EntryName };

function analyzeRenames(
  source: string,
  root: SgNode,
  object: SgNode,
  entries: NamedEntry[],
  variable: SgNode | null,
  optionArgumentStarts: Set<number>,
): EntryAnalysis {
  const dynamic = entries.some(
    ({ entry, name }) => !("name" in name) && !isPlainSpread(root, entry, optionArgumentStarts),
  );
  if (dynamic) return { edits: [], findings: [{ node: object, message: DYNAMIC_OBJECT }] };

  const names = new Set(entries.flatMap(({ name }) => ("name" in name ? [name.name] : [])));
  const legacy = entries.flatMap(({ entry, name }) =>
    "name" in name && REPLACEMENTS.has(name.name) ? [{ entry, name: name.name }] : [],
  );
  if (legacy.length === 0) return { edits: [], findings: [] };
  if (variable && !usedOnlyAsOptions(root, variable, optionArgumentStarts, OPTION_NAMES)) {
    return { edits: [], findings: [{ node: object, message: variableMessage(variable.text()) }] };
  }

  const analysis: EntryAnalysis = { edits: [], findings: [] };
  for (const { entry, name } of legacy) {
    const replacement = REPLACEMENTS.get(name)!;
    if (name === "yes" && pairValue(entry)?.kind() === "false") {
      analysis.edits.push(removalEdit(source, object, entry));
      continue;
    }
    if (names.has(replacement)) {
      analysis.findings.push({ node: entry, message: conflictMessage(name, replacement) });
      continue;
    }
    const result = renameEdits(entry, name, replacement);
    analysis.edits.push(...result.edits);
    analysis.findings.push(...result.findings);
  }
  return analysis;
}

/** The raw text of a string or template literal split at its commas, or null for a substitution. */
function commaSeparatedParts(literal: SgNode): string[] | null {
  const parts = [""];
  for (const child of literal.children().slice(1, -1)) {
    if (child.kind() === "template_substitution") return null;
    const text = child.text();
    const pieces =
      child.kind() !== "escape_sequence" ? text.split(",") : text === "\\," ? ["", ""] : [text];
    parts[parts.length - 1] += pieces[0];
    parts.push(...pieces.slice(1));
  }
  return parts;
}

/** `part` without the whitespace around it, keeping an escaped whitespace character at its end. */
function trimRaw(part: string): string {
  let end = part.length;
  while (end > 0 && /\s/u.test(part[end - 1]!)) {
    let backslashes = 0;
    while (part[end - 2 - backslashes] === "\\") backslashes += 1;
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return part.slice(0, end).trimStart();
}

/** The paths a string or template literal without substitutions lists, quoted as it is, when it has a comma. */
function listedPaths(value: SgNode): string[] | null {
  const literal = unwrapExpression(value);
  if (!literal || !LITERAL_KINDS.has(String(literal.kind()))) return null;
  const parts = commaSeparatedParts(literal);
  if (!parts || parts.length < 2) return null;
  const quote = literal.text()[0];
  return parts
    .map(trimRaw)
    .filter((part) => part.length > 0)
    .map((part) => `${quote}${part}${quote}`);
}

function concatenatedOperands(node: SgNode): SgNode[] {
  const inner = unwrapExpression(node);
  if (inner?.kind() !== "binary_expression" || inner.field("operator")?.text() !== "+") {
    return inner ? [inner] : [];
  }
  return [inner.field("left"), inner.field("right")].flatMap((operand) =>
    operand ? concatenatedOperands(operand) : [],
  );
}

/** Whether `value` is a template literal or a `+` concatenation with a comma in its literal text. */
function buildsCommaString(value: SgNode): boolean {
  return concatenatedOperands(value).some(
    (operand) =>
      LITERAL_KINDS.has(String(operand.kind())) &&
      operand
        .children()
        .some((child) => child.kind() !== "template_substitution" && child.text().includes(",")),
  );
}

/**
 * Split each `configPath` string literal in `entries` that lists configs, unless `blockedMessage`
 * gives the reason to report them instead.
 */
function analyzeConfigPath(
  entries: NamedEntry[],
  blockedMessage: () => string | null,
): EntryAnalysis {
  const analysis: EntryAnalysis = { edits: [], findings: [] };
  const splits: { entry: SgNode; edit: Edit }[] = [];
  for (const { entry, name } of entries) {
    if (!("name" in name) || name.name !== CONFIG_PATH || entry.kind() !== "pair") continue;
    const value = pairValue(entry);
    const paths = value ? listedPaths(value) : null;
    if (value && paths) {
      splits.push({ entry, edit: value.replace(`[${paths.join(", ")}]`) });
    } else if (value && buildsCommaString(value)) {
      analysis.findings.push({ node: entry, message: CONFIG_PATH_BUILT });
    }
  }
  const message = splits.length > 0 ? blockedMessage() : null;
  if (message) {
    analysis.findings.push(...splits.map(({ entry }) => ({ node: entry, message })));
  } else {
    analysis.edits.push(...splits.map(({ edit }) => edit));
  }
  return analysis;
}

function namedEntries(object: SgNode): NamedEntry[] {
  return objectEntries(object).map((entry) => ({ entry, name: entryName(entry) }));
}

function readsConfigPathOnlyAsOptions(
  root: SgNode,
  variable: SgNode,
  optionArgumentStarts: Set<number>,
): boolean {
  return usedOnlyAsOptions(
    root,
    variable,
    optionArgumentStarts,
    CONFIG_PATH_NAMES,
    SPREAD_SOURCE_PARENTS,
  );
}

type ObjectAnalysis = EntryAnalysis & { renamed: boolean; splitConfigPath: boolean };

function analyzeObject(
  source: string,
  root: SgNode,
  object: SgNode,
  variable: SgNode | null,
  optionArgumentStarts: Set<number>,
): ObjectAnalysis {
  const entries = namedEntries(object);
  const renames = analyzeRenames(source, root, object, entries, variable, optionArgumentStarts);
  const configPath = analyzeConfigPath(entries, () =>
    variable && !readsConfigPathOnlyAsOptions(root, variable, optionArgumentStarts)
      ? configPathVariableMessage(variable.text())
      : null,
  );
  return {
    edits: [...renames.edits, ...configPath.edits],
    findings: [...renames.findings, ...configPath.findings],
    renamed: renames.edits.length > 0,
    splitConfigPath: configPath.edits.length > 0,
  };
}

/**
 * Re-exports of the module, `import()` or `require()` of it, and uses of an imported `deploy` /
 * `apply` or of a namespace import that do not reach a call the transform handles, one per
 * statement.
 */
function reachFindings(root: SgNode, bindings: CliBindings): Finding[] {
  const findings = new Map<number, Finding>();
  const report = (node: SgNode, message: string) => {
    const statement = enclosingStatement(node);
    const start = statement.range().start.index;
    if (!findings.has(start)) findings.set(start, { node: statement, message });
  };
  for (const statement of cliReExports(root, FUNCTIONS)) report(statement, RE_EXPORTED);
  const namesFunction = namesAny(root, FUNCTIONS);
  if (namesFunction) {
    for (const call of cliModuleLoads(root)) {
      if (!takesOnlyOtherExports(call, FUNCTIONS)) report(call, loadedMessage(call));
    }
  }
  for (const reference of unfollowedReferences(root, bindings.functions, isCallee)) {
    report(reference, PASSED_ON);
  }
  const isNamespaceMember = (reference: SgNode) => {
    const parent = reference.parent();
    if (parent?.kind() === "nested_type_identifier") return true;
    if (parent?.kind() !== "member_expression") return false;
    return !FUNCTIONS.has(parent.field("property")?.text() ?? "") || isCallee(parent);
  };
  for (const reference of unfollowedReferences(root, bindings.namespaces, isNamespaceMember)) {
    if (reference.parent()?.kind() === "member_expression") {
      report(reference, PASSED_ON);
    } else if (leavesModule(root, reference)) {
      report(reference, RE_EXPORTED);
    } else if (namesFunction) {
      report(reference, namespacePassedOnMessage(reference.text()));
    }
  }
  return [...findings.values()];
}

type OptionSite = { object: SgNode; variable: SgNode | null };

function analyzeFile(source: string, root: SgNode): Analysis {
  const bindings = cliBindings(root);
  const analysis: Analysis = { edits: [], findings: [], exportedRewrites: [] };
  const sites = new Map<number, OptionSite>();
  const addSite = (object: SgNode, variable: SgNode | null) => {
    const start = object.range().start.index;
    const existing = sites.get(start);
    sites.set(start, { object, variable: existing?.variable ?? variable });
  };

  const optionArgumentStarts = new Set<number>();
  for (const call of callsTo(root, (callee) => isTargetCallee(callee, bindings))) {
    const argument = firstArgument(call);
    if (!argument) continue;
    const object = unwrapObject(argument);
    if (object) {
      addSite(object, null);
      continue;
    }
    const inner = unwrapExpression(argument);
    if (inner?.kind() === "undefined") continue;
    const named = inner?.kind() === "identifier" ? constObject(root, inner.text()) : null;
    if (named) {
      optionArgumentStarts.add(inner!.range().start.index);
      addSite(named.object, named.variable);
    } else {
      analysis.findings.push({ node: call, message: UNSEEN_OPTIONS });
    }
  }

  for (const satisfies of root.findAll({ rule: { kind: "satisfies_expression" } })) {
    const children = satisfies.children().filter((child) => child.isNamed());
    const object = unwrapObject(children[0] ?? null);
    if (!object || !isOptionType(children.at(-1), bindings)) continue;
    const declarator = satisfies.parent();
    const variable =
      declarator?.kind() === "variable_declarator" &&
      declarator.field("value")?.id() === satisfies.id() &&
      declarator.field("name")?.kind() === "identifier"
        ? declarator.field("name")
        : null;
    addSite(object, variable);
  }

  for (const declarator of root.findAll({ rule: { kind: "variable_declarator" } })) {
    const annotation = declarator.field("type");
    const type = annotation?.children().find((child) => child.isNamed());
    const object = unwrapObject(declarator.field("value"));
    const variable = declarator.field("name");
    if (!object || !isOptionType(type, bindings) || variable?.kind() !== "identifier") continue;
    addSite(object, variable);
  }

  for (const { object, variable } of sites.values()) {
    const result = analyzeObject(source, root, object, variable, optionArgumentStarts);
    analysis.edits.push(...result.edits);
    analysis.findings.push(...result.findings);
    if (result.edits.length === 0) continue;
    if (!(variable ? isExported(root, variable) : leavesModule(root, object))) continue;
    const name = variable?.text() ?? null;
    if (result.renamed) {
      analysis.exportedRewrites.push({ node: object, message: exportedMessage(name) });
    }
    if (result.splitConfigPath) {
      analysis.exportedRewrites.push({ node: object, message: exportedConfigPathMessage(name) });
    }
  }

  const spreadSources = new Map<number, { object: SgNode; variable: SgNode }>();
  for (const { object } of sites.values()) {
    for (const entry of objectEntries(object)) {
      const spread = spreadSource(root, entry);
      const start = spread?.object.range().start.index;
      if (spread && start !== undefined && !sites.has(start)) spreadSources.set(start, spread);
    }
  }
  for (const { object, variable } of spreadSources.values()) {
    const result = analyzeConfigPath(namedEntries(object), () =>
      isExported(root, variable) ||
      !readsConfigPathOnlyAsOptions(root, variable, optionArgumentStarts)
        ? spreadConfigPathMessage(variable.text())
        : null,
    );
    analysis.edits.push(...result.edits);
    analysis.findings.push(...result.findings);
  }

  for (const { name, statement, isNamespace } of bindings.shadowed) {
    const reachesImport = (callee: SgNode) =>
      isNamespace
        ? callee.kind() === "member_expression" &&
          callee.field("object")?.text() === name &&
          FUNCTIONS.has(callee.field("property")?.text() ?? "")
        : callee.kind() === "identifier" && callee.text() === name;
    if (callsTo(root, reachesImport).some((call) => firstArgument(call) !== null)) {
      analysis.findings.push({ node: statement, message: shadowedMessage(name) });
    }
  }
  analysis.findings.push(...reachFindings(root, bindings));
  return analysis;
}

function parse(source: string, filePath: string): SgNode | null {
  return source.includes(CLI_MODULE) ? parseRoot(source, filePath) : null;
}

/**
 * Rewrite the deprecated `yes`, `noValidate`, and `noCache` options of `deploy()` / `apply()`
 * from `@tailor-platform/sdk/cli` to `confirm`, `validate`, and `cache`, in the object literal a
 * call passes, directly or as a `const`, and in an object literal checked with `satisfies` or
 * annotated as `DeployOptions`, `ApplyOptions`, or `BuildOnlyDeployOptions`, and rewrite a
 * `configPath` string literal there, or in a `const` object literal spread into those options,
 * that lists configs separated by commas to an array.
 * @param source - File contents
 * @param filePath - Path to the file being transformed
 * @returns Transformed source, or null when nothing matched
 */
export default function transform(source: string, filePath = ""): string | null {
  const root = parse(source, filePath);
  if (!root) return null;
  const { edits } = analyzeFile(source, root);
  return edits.length === 0 ? null : root.commitEdits(edits);
}

/**
 * Report the options the transform leaves: a `yes` not written as `true` or `false`, an object
 * with a spread or a computed key, an option set next to its replacement or as a method, options
 * a call passes that the transform cannot see, a variable the file also uses in another way, an
 * import of `deploy`, `apply`, or the module whose name the file binds again, a re-export of
 * `deploy`, `apply`, or the module, including a value the file exports that holds a namespace
 * import of the module, an `import()` or `require()` of the module in a file that names `deploy`
 * or `apply`, a use of `deploy` or `apply` other than a call, and, in a file that names either, a
 * use of a namespace import of the module other than as `<name>.member`, a `configPath` built with
 * a comma in a template literal or a `+` concatenation, and a `configPath` that lists configs in an
 * object spread into the options that the file exports or also uses in another way.
 * @param source - File contents
 * @param filePath - Path to the file being reviewed
 * @param relativePath - Repository-relative path reported to the user
 * @returns Findings for options needing a manual change
 */
export function reviewFindings(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  const root = parse(source, filePath);
  if (!root) return [];
  return analyzeFile(source, root).findings.map((finding) =>
    toReviewFinding(finding, relativePath),
  );
}

/**
 * Report each exported options object the transform rewrites, so the modules that import it and
 * read `yes`, `noValidate`, `noCache`, or `configPath` from it get updated too.
 * @param source - File contents before the transform
 * @param filePath - Path to the file being reviewed
 * @param relativePath - Repository-relative path reported to the user
 * @returns Findings for exported objects the transform rewrites
 */
export function reviewFindingsBeforeTransform(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  const root = parse(source, filePath);
  if (!root) return [];
  return analyzeFile(source, root).exportedRewrites.map((finding) =>
    toReviewFinding(finding, relativePath),
  );
}

function toReviewFinding(finding: Finding, relativePath: string): LlmReviewFinding {
  return {
    file: relativePath,
    line: lineOf(finding.node),
    message: finding.message,
    excerpt: excerptOf(finding.node),
  };
}
