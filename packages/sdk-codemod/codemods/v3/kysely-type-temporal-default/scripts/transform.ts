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
  literalText,
  objectEntries,
  pairValue,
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

/**
 * The values an object literal gives a key.
 * @param root - The file's root node
 * @param object - The object literal
 * @param key - The key
 * @returns The values in source order, null for an entry that may set the key but cannot be read
 */
function valuesOf(root: SgNode, object: SgNode, key: string): Array<SgNode | null> {
  return objectEntries(object).flatMap((entry) => {
    if (entry.kind() === "spread_element") {
      return spreadValues(root, entry.children().at(-1)!, key);
    }
    if (entry.kind() === "method_definition") {
      const method = entry.field("name")!;
      const isStatic = method.kind() !== "computed_property_name";
      return isStatic && (literalText(method) ?? method.text()) !== key ? [] : [null];
    }
    const name = entryKey(entry);
    if (name === null) return [null];
    return name === key ? [pairValue(entry) ?? entry] : [];
  });
}

function spreadValues(root: SgNode, spread: SgNode, key: string): Array<SgNode | null> {
  const object = objectAt(root, spread);
  if (object) return valuesOf(root, object, key);
  const value = unwrapExpression(spread)!;
  const branches =
    value.kind() === "ternary_expression"
      ? [value.field("consequence")!, value.field("alternative")!]
      : value.field("operator")?.text() === "&&"
        ? [value.field("right")!]
        : [];
  const setsNothing =
    branches.length > 0 && branches.every((branch) => spreadValues(root, branch, key).length === 0);
  return setsNothing ? [] : [null];
}

/** What an expression evaluates to, as far as the `const`s and object literals of its file show. */
function valueOf(root: SgNode, node: SgNode): SgNode {
  const value = unwrapExpression(node)!;
  if (value.kind() === "identifier" || value.kind() === "shorthand_property_identifier") {
    const held = isShadowed(value) ? null : topLevelConst(root, value.text());
    return held ? valueOf(root, held) : value;
  }
  const object = value.field("object");
  const key = value.field("property")?.text() ?? literalText(value.field("index"));
  if (!object || key === null) return value;
  const holder = valueOf(root, object);
  const member = holder.kind() === "object" ? valuesOf(root, holder, key).at(-1) : null;
  return member ? valueOf(root, member) : value;
}

function isOptionalChain(node: SgNode | null): boolean {
  if (!node) return false;
  return (
    node.children().some((child) => child.kind() === "optional_chain") ||
    isOptionalChain(node.field("object") ?? node.field("function"))
  );
}

/** Whether the source shows that an expression may evaluate to `undefined`. */
function mayBeUndefined(root: SgNode, node: SgNode): boolean {
  const value = valueOf(root, node);
  const fieldMayBe = (name: string) => mayBeUndefined(root, value.field(name)!);
  switch (value.kind()) {
    case "undefined":
      return true;
    case "unary_expression":
      return value.field("operator")!.text() === "void";
    case "ternary_expression":
      return fieldMayBe("consequence") || fieldMayBe("alternative");
    case "binary_expression": {
      const operator = value.field("operator")!.text();
      if (operator === "&&") return fieldMayBe("left") || fieldMayBe("right");
      return (operator === "||" || operator === "??") && fieldMayBe("right");
    }
    default:
      return isOptionalChain(value);
  }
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
    const values = valuesOf(root, object, OPTION);
    const value = values.at(-1);
    if (value === null && values.some((earlier) => earlier !== null)) {
      findings.push({
        node: call,
        message: `A spread or computed key after \`${OPTION}\` may set it to \`undefined\`, which v3 reads as \`true\`. If nothing should replace the value, put \`${OPTION}\` last.`,
      });
    } else if (value === null) unread("The options have a spread or computed key");
    else if (value) {
      if (mayBeUndefined(root, value)) {
        findings.push({
          node: call,
          message: `\`${OPTION}\` may be \`undefined\` here, and v3 then uses its new default, \`true\`. Make it \`false\` in that case, for example with \`?? false\`, to keep the \`Date\` and string columns.`,
        });
      }
    } else {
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
