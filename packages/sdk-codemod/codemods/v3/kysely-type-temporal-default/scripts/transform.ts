import {
  callArguments,
  excerptOf,
  findImportStatements,
  importBindings,
  isCallee,
  isInsideImportStatement,
  lineOf,
  parseRoot,
} from "../../../../src/ast-grep-helpers";
import {
  addFirst,
  contextOf,
  mayBeUndefined,
  objectAt,
  optionOf,
  placeFor,
  valuesOf,
} from "../../../../src/object-literal";
import type { LlmReviewFinding } from "../../../../src/types";
import type { Edit, SgNode } from "@ast-grep/napi";

const PLUGIN_MODULE = "@tailor-platform/sdk/plugin/kysely-type";
const PLUGIN = "kyselyTypePlugin";
const OPTION = "temporal";
const KEEP_V2_DEFAULT = `${OPTION}: false`;

type Analysis = { root: SgNode; edits: Edit[]; findings: Array<{ node: SgNode; message: string }> };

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

function analyze(source: string, filePath: string): Analysis | null {
  if (!source.includes(PLUGIN_MODULE)) return null;
  const root = parseRoot(source, filePath);
  if (!root) return null;
  const edits = new Map<number, Edit>();
  const findings: Analysis["findings"] = [];
  const add = (edit: Edit) => edits.set(edit.startPos, edit);
  const references = pluginReferences(root);
  const uses = references.flatMap((reference) => callArguments(reference.parent()!));
  for (const reference of references) {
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
    const values = valuesOf(root, object, OPTION);
    const isUndefined = values.some((value) => value && mayBeUndefined(value));
    if (values.every(Boolean) && !isUndefined) continue;
    const { value: written } = optionOf(root, object, OPTION);
    const place = placeFor(root, options, uses)!;
    if (written && !mayBeUndefined(written)) {
      findings.push({
        node: call,
        message: `A spread or computed key after \`${OPTION}\` may set it to \`undefined\`, which v3 reads as \`true\`. If nothing should replace the value, put \`${OPTION}\` last.`,
      });
    } else if (isUndefined) {
      findings.push({
        node: call,
        message: `\`${OPTION}\` may be \`undefined\` here, and v3 then uses its new default, \`true\`. Make it \`false\` in that case, for example with \`?? false\`, to keep the \`Date\` and string columns.`,
      });
    } else if (values.length > 1 || values.includes(null)) {
      unread("The options have a spread or computed key");
    } else if (contextOf(place) === "type") {
      findings.push({
        node: call,
        message: `v3 changes the default of \`${OPTION}\` to \`true\`, and the options have a type annotation or \`satisfies\`, which may not allow the option. Set \`${KEEP_V2_DEFAULT}\` there to keep the \`Date\` and string columns.`,
      });
    } else add(addFirst(source, place, KEEP_V2_DEFAULT));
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
 * Report the uses of `kyselyTypePlugin` whose options this transform cannot read or change, or
 * whose `temporal` may be `undefined`.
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
