import {
  callArguments,
  entryKey,
  lineOf,
  objectEntries,
  parseRoot,
  unwrapExpression,
} from "../../../../src/ast-grep-helpers";
import type { LlmReviewFinding } from "../../../../src/types";
import type { SgNode } from "@ast-grep/napi";

const UPLOAD_NAME = "^(?:upload|uploadFile)$";
const NAME_KINDS = [
  "identifier",
  "property_identifier",
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
];

function passesEncoding(name: SgNode): boolean {
  const parent = name.parent();
  const callee = parent?.kind() === "member_expression" ? parent : name;
  const call = callee.parent();
  const options = unwrapExpression((call && callArguments(call).at(-1)) ?? null);
  return (
    options?.kind() === "object" &&
    objectEntries(options).some((entry) => entryKey(entry) === "encoding")
  );
}

function isPlainImport(name: SgNode): boolean {
  const specifier = name.parent();
  return specifier?.kind() === "import_specifier" && !specifier.field("alias");
}

function declaresFunction(name: SgNode): boolean {
  const kind = name.parent()?.kind();
  return kind === "function_declaration" || kind === "function_signature";
}

export default function transform(): null {
  return null;
}

/**
 * Report the first use of a file upload that does not show the encoding it passes.
 * @param source - File contents
 * @param filePath - Absolute path to the file being reviewed
 * @param relativePath - Project-relative path reported to the user
 * @returns At most one finding
 */
export function reviewFindings(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  if (!source.includes("upload")) return [];
  const use = parseRoot(source, filePath)
    ?.findAll({ rule: { any: NAME_KINDS.map((kind) => ({ kind, regex: UPLOAD_NAME })) } })
    .find((name) => !isPlainImport(name) && !passesEncoding(name));
  if (!use) return [];
  const line = lineOf(use);
  return [
    {
      file: relativePath,
      line,
      message: declaresFunction(use)
        ? `This declares \`${use.text()}\`. If \`fileUtilsPlugin\` generated this file, run \`tailor generate\` instead of editing it. Otherwise, if it uploads through the SDK, check that each upload in the file passes \`encoding\` for a string, which v3 requires.`
        : `\`${use.text()}\` is used here without an \`encoding\` that the codemod can see, which v3 requires for a string. If this is the SDK's file upload and its data may be a string, pass \`encoding\`.`,
      excerpt: source.split("\n")[line - 1]!.trim(),
    },
  ];
}
