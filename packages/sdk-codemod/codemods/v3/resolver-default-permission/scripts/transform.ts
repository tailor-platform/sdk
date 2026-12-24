import * as fs from "node:fs";
import * as path from "pathe";
import {
  arrayElements,
  callArgument,
  callArguments,
  entryKey,
  excerptOf,
  findImportStatements,
  hasDynamicKey,
  importBindings,
  lineOf,
  literalText,
  objectEntries,
  pairValue,
  parseRoot,
  stringValue,
  topLevelConst,
  unwrapExpression,
  valueOrEntry,
} from "../../../../src/ast-grep-helpers";
import { findDefineConfigCalls } from "../../../../src/define-config";
import {
  accessedKey,
  addFirst,
  constValue,
  contextOf,
  entriesOf,
  objectAt,
  optionOf,
  placeFor,
} from "../../../../src/object-literal";
import { defaultExportOf } from "../../../../src/workspace-config/config-module";
import type { LlmReviewFinding } from "../../../../src/types";
import type { Edit, SgNode } from "@ast-grep/napi";

const OPTION = "defaultPermission";
const ALLOW_ALL = `${OPTION}: "allowAnonymous"`;
const CONFIG_FUNCTIONS: ReadonlySet<string> = new Set([
  "defineConfig",
  "defineApp",
  "defineWorkspace",
]);
const DEFAULT_BY_NAME = { rule: { kind: "export_specifier", regex: "\\bdefault['\"]?$" } };
const PLUGINS_EXPORT = {
  rule: {
    regex: "^export\\s*(\\*|\\{[^}]*\\bplugins\\b|(let|var|const)\\b[^=]*\\bplugins\\b)",
  },
};

type Analysis = { root: SgNode; edits: Edit[]; findings: Array<{ node: SgNode; message: string }> };

/** The resolvers of a namespace without `permission`, and why others may have none. */
type Survey = { open: string[]; unread: string[] };

/** What an expression evaluates to, read through the `const`s and object literals of its file, or null. */
function valueAt(root: SgNode, node: SgNode | null): SgNode | null {
  const value = unwrapExpression(node);
  if (value?.kind() === "identifier" || value?.kind() === "shorthand_property_identifier") {
    return valueAt(root, constValue(root, value));
  }
  if (!value?.field("object")) return value;
  const key = accessedKey(value);
  const object = valueAt(root, value.field("object"));
  if (key === null || object?.kind() !== "object") return null;
  return valueAt(root, optionOf(root, object, key).value ?? null);
}

/** Whether an expression may evaluate to `undefined`, read through the `const`s of its file. */
function mayBeUndefined(node: SgNode): boolean {
  const value = valueAt(node.getRoot().root(), node);
  if (!value) return false;
  const field = (name: string) => value.field(name)!;
  switch (value.kind()) {
    case "ternary_expression":
      return mayBeUndefined(field("consequence")) || mayBeUndefined(field("alternative"));
    case "binary_expression":
      return (
        mayBeUndefined(field("right")) ||
        (field("operator").text() === "&&" && mayBeUndefined(field("left")))
      );
    case "array":
      return false;
    default:
      return value.text().includes("undefined");
  }
}

/** Whether a node calls a function imported from an SDK package, and the one named `name` if given. */
function callsSdk(root: SgNode, node: SgNode, name?: string): boolean {
  const [object, member] = (node.children()[0]?.text() ?? "").split(".");
  return findImportStatements(root)
    .flatMap(importBindings)
    .some(
      ({ source, importedName = member, localName }) =>
        source.startsWith("@tailor-platform/sdk") &&
        localName === object &&
        (name === undefined || name === importedName),
    );
}

function hasOtherPlugins(root: SgNode): boolean {
  const plugins = unwrapExpression(topLevelConst(root, "plugins"));
  if (!plugins) return root.find(PLUGINS_EXPORT) !== null;
  return (
    !callsSdk(root, plugins) || callArguments(plugins).some((plugin) => !callsSdk(root, plugin))
  );
}

/** The files `files` patterns select, as the CLI does, and the patterns that match none. */
function selectFiles(dir: string, patterns: string[]): { files: string[]; unmatched: string[] } {
  const files = new Set<string>();
  const unmatched: string[] = [];
  for (const [index, pattern] of patterns.entries()) {
    if (pattern.startsWith("!")) continue;
    const excluded = patterns.slice(index + 1).filter((later) => later.startsWith("!"));
    const matched = fs.globSync(path.resolve(dir, pattern));
    if (matched.length === 0) unmatched.push(pattern);
    for (const file of matched) {
      const isExcluded = excluded.some((later) =>
        path.matchesGlob(file, path.resolve(dir, later.slice(1))),
      );
      if (!isExcluded) files.add(file);
    }
  }
  return { files: [...files].toSorted(), unmatched };
}

/** The options of the resolver a file default-exports: undefined when no default export, null when unreadable. */
function resolverOptions(file: string): SgNode[] | null | undefined {
  const isFile = fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  const root = isFile ? parseRoot(fs.readFileSync(file, "utf-8"), file) : null;
  if (!root) return null;
  const exported = unwrapExpression(defaultExportOf(root)?.value ?? null);
  if (!exported) return root.find(DEFAULT_BY_NAME) ? null : undefined;
  const options = callsSdk(root, exported, "createResolver") ? callArgument(exported) : null;
  return options?.kind() === "object" && !hasDynamicKey(options) ? objectEntries(options) : null;
}

function surveyNamespace(root: SgNode, namespace: SgNode, dir: string): Survey {
  const survey: Survey = { open: [], unread: [] };
  const { value: listed, unread } = optionOf(root, namespace, "files");
  if (unread ?? optionOf(root, namespace, OPTION).unread) {
    survey.unread.push(
      `the namespace has a spread or computed key (if that sets \`${OPTION}\`, remove the written one)`,
    );
  }
  if (hasOtherPlugins(root)) {
    survey.unread.push("a plugin may generate resolvers without `permission`");
  }
  const value = unwrapExpression(listed ?? null);
  const patterns = value?.kind() === "array" ? arrayElements(value).map(literalText) : [null];
  const readable = patterns.filter((pattern) => pattern !== null);
  if (readable.length < patterns.length) {
    survey.unread.push("`files` is not an array of string literals");
  }
  const { files, unmatched } = selectFiles(dir, readable);
  survey.unread.push(...unmatched.map((pattern) => `\`${pattern}\` matches no file`));
  let hasResolver = false;
  for (const file of files) {
    const options = resolverOptions(file);
    if (options === undefined) continue;
    hasResolver = true;
    const relative = path.relative(dir, file);
    const option = (key: string) => options?.find((entry) => entryKey(entry) === key);
    const permission = option("permission");
    if (!options) {
      survey.unread.push(
        `\`${relative}\` does not default-export a \`createResolver()\` call it can read`,
      );
    } else if (!permission || mayBeUndefined(valueOrEntry(permission))) {
      const name = option("name");
      survey.open.push((name && literalText(pairValue(name))) ?? relative);
    }
  }
  if (!hasResolver && survey.unread.length === 0) {
    survey.unread.push("`files` leads to no resolver");
  }
  return survey;
}

function writtenMessage(names: string, { open, unread }: Survey): string {
  return [
    `The codemod wrote \`${ALLOW_ALL}\` on resolver namespace ${names}, so that callers who are not logged in can still call its resolvers in v3.`,
    ...(open.length > 0 ? [`Resolvers without \`permission\`: ${open.join(", ")}.`] : []),
    ...(unread.length > 0 ? [`It could not check every resolver: ${unread.join("; ")}.`] : []),
    "Replace the default with the access you want.",
  ].join(" ");
}

function analyze(source: string, filePath: string): Analysis | null {
  const found = findDefineConfigCalls(source, filePath, CONFIG_FUNCTIONS);
  if (!found) return null;
  const { root } = found;
  const edits = new Map<number, Edit>();
  const findings = new Map<number, Analysis["findings"][number]>();
  const written = new Map<number, Set<string>>();
  const report = (node: SgNode, message: string) =>
    findings.set(node.range().start.index, { node, message });
  const leave = (node: SgNode, reason: string) =>
    report(
      node,
      `The codemod changed nothing here: ${reason}. From v3, callers who are not logged in cannot call a resolver unless the resolver or its namespace allows it. Set \`${OPTION}\` on each namespace that has a resolver without \`permission\`; \`"allowAnonymous"\` keeps it open.`,
    );

  const entries: SgNode[] = [];

  const visitNamespace = (entry: SgNode) => {
    const key = entry.kind() === "pair" ? stringValue(entry.children()[0]!) : excerptOf(entry);
    const name = `resolver namespace \`${key}\``;
    const namespace = objectAt(root, valueOrEntry(entry));
    if (!namespace) {
      leave(entry, `${name} is not an object literal or a \`const\` of this file`);
      return;
    }
    const external = unwrapExpression(optionOf(root, namespace, "external").value ?? null);
    const declared = optionOf(root, namespace, OPTION).value;
    if (external?.text() === "true" || (declared && !mayBeUndefined(declared))) return;
    const survey = surveyNamespace(root, namespace, path.dirname(filePath));
    if (survey.open.length + survey.unread.length === 0) return;
    if (declared) {
      leave(entry, `\`${OPTION}\` of ${name} may be \`undefined\``);
      return;
    }
    const place = placeFor(root, valueOrEntry(entry), entries.map(valueOrEntry));
    if (!place) {
      leave(
        entry,
        `${name} is in a \`const\` that other code takes it from, and a default there would reach that code too, so set it in a copy of the namespace where the config uses it`,
      );
      return;
    }
    const context = contextOf(place);
    const holder = place.kind() === "object" ? place.parent()! : entry;
    if (context === "type") {
      leave(
        holder,
        `${name} is held in a value with a type annotation or \`satisfies\`, which may not allow the option`,
      );
    } else {
      const isWidened = context === "const" && path.extname(filePath).includes("ts");
      const edit = addFirst(source, place, isWidened ? `${ALLOW_ALL} as const` : ALLOW_ALL);
      edits.set(edit.startPos, edit);
      const names = (written.get(edit.startPos) ?? new Set<string>()).add(`\`${key}\``);
      written.set(edit.startPos, names);
      report(holder, writtenMessage([...names].join(" and "), survey));
    }
  };

  for (const call of found.calls) {
    if ("reason" in call) {
      leave(call.node, call.reason);
      continue;
    }
    const { value: resolver, unread } = optionOf(root, call.config, "resolver");
    if (unread) leave(unread, "this spread or computed key may set `resolver`");
    if (!resolver) continue;
    const namespaces = objectAt(root, resolver);
    if (namespaces) entries.push(...entriesOf(root, namespaces));
    else leave(resolver, "`resolver` is not an object literal or a `const` of this file");
  }
  entries.forEach(visitNamespace);
  return { root, edits: [...edits.values()], findings: [...findings.values()] };
}

/**
 * Add `defaultPermission: "allowAnonymous"` to the resolver namespaces that declare no default,
 * except those where it can tell that every resolver declares its own `permission`.
 * @param source - File contents
 * @param filePath - Absolute path to the file being transformed
 * @returns Transformed source, or null when it writes no default
 */
export default function transform(source: string, filePath: string): string | null {
  const analysis = analyze(source, filePath);
  return analysis && analysis.edits.length > 0 ? analysis.root.commitEdits(analysis.edits) : null;
}

/**
 * Report each default this transform writes, and the configs and namespaces it cannot read or change.
 * @param source - File contents before the transform
 * @param filePath - Absolute path to the file being reviewed
 * @param relativePath - Project-relative path reported to the user
 * @returns The findings
 */
export function reviewFindingsBeforeTransform(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  return (analyze(source, filePath)?.findings ?? []).map(({ node, message }) => ({
    file: relativePath,
    line: lineOf(node),
    message,
    excerpt: excerptOf(node),
  }));
}
