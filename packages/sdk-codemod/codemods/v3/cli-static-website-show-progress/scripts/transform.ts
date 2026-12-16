import {
  callArguments,
  excerptOf,
  isCallee,
  lineOf,
  literalText,
  parseRoot,
  unwrapExpression,
} from "../../../../src/ast-grep-helpers";
import { enclosingStatement, unfollowedReferences } from "../../../../src/cli-export-reach";
import type { LlmReviewFinding } from "../../../../src/types";
import type { SgNode } from "@ast-grep/napi";

const NAME = "deployStaticWebsite";

const FIFTH_ARGUMENT =
  "This call passes `deployStaticWebsite()` a fifth argument that is not written as an options object or `undefined`, or spreads arguments that may supply one; its boolean `showProgress` argument is removed in v3: where the call passes a boolean, delete it, or pass `{ onProgress }` where the call relies on the printed progress.";
const PASSED_ON =
  "This uses `deployStaticWebsite` other than by calling it (re-exported, exported, held in a variable, passed on, or called through `.call()`), so the codemod cannot see the arguments of its calls; its boolean fifth argument `showProgress` is removed in v3: where they pass it, delete it, or pass `{ onProgress }` where they rely on the printed progress.";

/** `deployStaticWebsite` and the names the file binds it to by renaming an import or a destructure. */
function localNames(root: SgNode): Set<string> {
  const names = new Set([NAME]);
  for (const spec of root.findAll({ rule: { kind: "import_specifier" } })) {
    const alias = spec.field("alias");
    if (spec.field("name")?.text() === NAME && alias) names.add(alias.text());
  }
  for (const pair of root.findAll({ rule: { kind: "pair_pattern" } })) {
    const value = pair.field("value");
    if (pair.field("key")?.text() === NAME && value?.kind() === "identifier") {
      names.add(value.text());
    }
  }
  return names;
}

/** Whether `node` reads `deployStaticWebsite` as a member, through `.` or a literal subscript. */
function readsAsMember(node: SgNode): boolean {
  if (node.kind() === "member_expression") return node.field("property")?.text() === NAME;
  return literalText(node.field("index")) === NAME;
}

function isTargetCallee(callee: SgNode, names: ReadonlySet<string>): boolean {
  return callee.kind() === "identifier" ? names.has(callee.text()) : readsAsMember(callee);
}

function passesShowProgress(call: SgNode): boolean {
  const args = callArguments(call);
  if (args.some((arg) => arg.kind() === "spread_element")) return true;
  const fifth = args[4];
  if (fifth === undefined) return false;
  const kind = unwrapExpression(fifth)?.kind();
  return kind !== "object" && kind !== "undefined";
}

function findings(root: SgNode): { node: SgNode; message: string }[] {
  const reported = new Map<number, { node: SgNode; message: string }>();
  const report = (node: SgNode, message: string) => {
    const statement = enclosingStatement(node);
    const start = statement.range().start.index;
    reported.set(start, { node: statement, message });
  };
  const names = localNames(root);
  for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
    const callee = call.field("function");
    if (callee && isTargetCallee(callee, names) && passesShowProgress(call)) {
      report(call, FIFTH_ARGUMENT);
    }
  }
  for (const reference of unfollowedReferences(root, names, isCallee)) report(reference, PASSED_ON);
  const members = root.findAll({
    rule: { any: [{ kind: "member_expression" }, { kind: "subscript_expression" }] },
  });
  for (const member of members) {
    if (
      readsAsMember(member) &&
      !isCallee(member) &&
      !member.inside({ rule: { kind: "type_query" } })
    ) {
      report(member, PASSED_ON);
    }
  }
  return [...reported.values()];
}

/**
 * The script only reports: what replaces `showProgress` depends on whether the caller relies on
 * the printed progress.
 * @param _source - File contents
 * @param _filePath - Path to the file
 * @returns Always null
 */
export default function transform(_source: string, _filePath: string): null {
  return null;
}

/**
 * Report each call of `deployStaticWebsite()`, under its own name, a name an import or a
 * destructure renames it to, or as a member, whose fifth argument is not an options object or
 * `undefined` or that spreads arguments, and each use of it other than a call: a re-export, an
 * export, a variable or property holding it, or `.call()`.
 * @param source - File contents
 * @param filePath - Path to the file being reviewed
 * @param relativePath - Repository-relative path reported to the user
 * @returns Findings for calls needing a manual change
 */
export function reviewFindings(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  if (!source.includes(NAME)) return [];
  const root = parseRoot(source, filePath);
  if (!root) return [];
  return findings(root).map(({ node, message }) => ({
    file: relativePath,
    line: lineOf(node),
    message,
    excerpt: excerptOf(node),
  }));
}
