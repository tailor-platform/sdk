import {
  callArguments,
  entryKey,
  excerptOf,
  findImportStatements,
  importBindings,
  isCallee,
  isInsideImportStatement,
  isShadowed,
  lineOf,
  objectEntries,
  parseRoot,
  topLevelConst,
  unwrapExpression,
} from "../../../../src/ast-grep-helpers";
import { lineIndent } from "../../../../src/workspace-config/text";
import type { LlmReviewFinding } from "../../../../src/types";
import type { Edit, SgNode } from "@ast-grep/napi";

const PLUGIN_MODULE = "@tailor-platform/sdk/plugin/kysely-type";
const PLUGIN = "kyselyTypePlugin";
const OPTION = "temporal";
const KEEP_V2_DEFAULT = `${OPTION}: false`;

type Analysis = { root: SgNode; edits: Edit[]; findings: Array<{ node: SgNode; message: string }> };

function isCheckedAgainstType(object: SgNode): boolean {
  let parent = object.parent();
  while (parent?.kind() === "as_expression" || parent?.kind() === "parenthesized_expression") {
    parent = parent.parent();
  }
  return parent?.kind() === "satisfies_expression";
}

function pluginReferences(root: SgNode): SgNode[] {
  const names = new Set<string>();
  for (const { source, importedName, localName } of findImportStatements(root).flatMap(
    importBindings,
  )) {
    if (source !== PLUGIN_MODULE) continue;
    if (importedName === undefined) names.add(`${localName}.${PLUGIN}`);
    else if (importedName === PLUGIN) names.add(localName);
  }
  return root
    .findAll({
      rule: {
        any: [
          { kind: "identifier" },
          { kind: "shorthand_property_identifier" },
          { kind: "member_expression" },
        ],
      },
    })
    .filter(
      (node) =>
        names.has(node.text()) &&
        !isInsideImportStatement(node) &&
        node.parent()?.kind() !== "type_query",
    );
}

function objectAt(root: SgNode, node: SgNode | null): SgNode | null {
  const value = unwrapExpression(node);
  if (value?.kind() === "identifier" && isShadowed(value)) return null;
  const object =
    value?.kind() === "identifier" ? unwrapExpression(topLevelConst(root, value.text())) : value;
  return object?.kind() === "object" ? object : null;
}

/** Whether an object sets the option, or null when a part of it that cannot be read may. */
function setsOption(root: SgNode, object: SgNode): boolean | null {
  const parts = objectEntries(object).map((entry) => {
    if (entry.kind() !== "spread_element") {
      const key = entryKey(entry);
      return key === null ? null : key === OPTION;
    }
    const spread = objectAt(root, entry.children().at(-1) ?? null);
    return spread && setsOption(root, spread);
  });
  if (parts.includes(true)) return true;
  return parts.includes(null) ? null : false;
}

function addFirst(source: string, object: SgNode): Edit {
  const [first] = objectEntries(object);
  const at = object.range().start.index + 1;
  const insertedText = !first
    ? ` ${KEEP_V2_DEFAULT} `
    : lineOf(first) === lineOf(object)
      ? ` ${KEEP_V2_DEFAULT},`
      : `\n${lineIndent(source, first)}${KEEP_V2_DEFAULT},`;
  return { startPos: at, endPos: at, insertedText };
}

function analyze(source: string, filePath: string): Analysis | null {
  if (!source.includes(PLUGIN_MODULE)) return null;
  const root = parseRoot(source, filePath);
  if (!root) return null;
  const edits = new Map<number, Edit>();
  const findings: Analysis["findings"] = [];
  const add = (edit: Edit) => edits.set(edit.startPos, edit);
  for (const reference of pluginReferences(root)) {
    if (!isCallee(reference)) {
      findings.push({
        node: reference,
        message: `\`${PLUGIN}\` is used here without being called, so the codemod does not follow it. v3 changes the default of its \`${OPTION}\` option to \`true\`: where a call leaves the option out, set \`${KEEP_V2_DEFAULT}\` to keep the \`Date\` and string columns.`,
      });
      continue;
    }
    const call = reference.parent()!;
    const unread = (what: string) =>
      findings.push({
        node: call,
        message: `${what}, so the codemod cannot tell whether they set \`${OPTION}\`, whose default v3 changes to \`true\`. If they do not, set \`${KEEP_V2_DEFAULT}\` to keep the \`Date\` and string columns.`,
      });
    const [options] = callArguments(call);
    if (!options) {
      const { start, end } = call.children().at(-1)!.range();
      add({
        startPos: start.index,
        endPos: end.index,
        insertedText: `({ ${KEEP_V2_DEFAULT} })`,
      });
      continue;
    }
    const object = objectAt(root, options);
    if (!object) {
      unread("The options are not an object literal or a `const` of this file");
      continue;
    }
    const sets = setsOption(root, object);
    if (sets === null) unread("The options have a spread or computed key");
    else if (!sets) {
      const name = unwrapExpression(options)!.text();
      if (topLevelConst(root, name)?.parent()?.field("type") || isCheckedAgainstType(object)) {
        findings.push({
          node: call,
          message: `v3 changes the default of \`${OPTION}\` to \`true\`, and the options have a type annotation or \`satisfies\`, which may not allow the option. Set \`${KEEP_V2_DEFAULT}\` there to keep the \`Date\` and string columns.`,
        });
      } else add(addFirst(source, object));
    }
  }
  return { root, edits: [...edits.values()], findings };
}

/**
 * Add `temporal: false` to the `kyselyTypePlugin()` calls that leave the option out.
 * @param source - File contents
 * @param filePath - Absolute path to the file being transformed
 * @returns Transformed source, or null when nothing matched
 */
export default function transform(source: string, filePath: string): string | null {
  const analysis = analyze(source, filePath);
  return analysis && analysis.edits.length > 0 ? analysis.root.commitEdits(analysis.edits) : null;
}

/**
 * Report the uses of `kyselyTypePlugin` whose options this transform cannot read or change.
 * @param source - File contents
 * @param filePath - Absolute path to the file being reviewed
 * @param relativePath - Project-relative path reported to the user
 * @returns Findings for uses needing a manual check
 */
export function reviewFindings(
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
