import { parseSync } from "oxc-parser";
import { internalError } from "#/cli/shared/errors";
import { walkAst } from "../services/workflow/ast-walk";
import { analyzeBindings, literalString, memberName, type RuntimeMethod } from "./runtime-bindings";
import type { ASTNode } from "../services/workflow/ast-utils";

interface ScanHit {
  /** String index into the scanned code, pointing at the called method name. */
  offset: number;
}

export interface ScanResult {
  reads: (ScanHit & { table: string })[];
  writes: (ScanHit & { table: string })[];
  secrets: (ScanHit & { vault: string; name: string })[];
  starts: (ScanHit & { kind: "workflow" | "job"; name: string })[];
  unresolved: (ScanHit & { call: string })[];
}

const READ_METHODS = new Set(["selectFrom", "innerJoin", "leftJoin", "rightJoin", "fullJoin"]);
const WRITE_METHODS = new Set([
  "insertInto",
  "updateTable",
  "deleteFrom",
  "mergeInto",
  "replaceInto",
]);

function tableName(value: string | undefined): string | undefined {
  return value?.trim().split(/\s+/)[0] || undefined;
}

/**
 * Scan one bundled function for TailorDB table access, secret reads, workflow/job starts
 * and calls whose target could not be resolved statically.
 * @param code - Bundled ESM source of a single function
 * @returns Hits with the string offset of each call
 */
export function scanBundle(code: string): ScanResult {
  const { program, errors } = parseSync("bundle.mjs", code, { lang: "js", sourceType: "module" });
  if (errors.length > 0) {
    throw internalError(`The bundle could not be parsed: ${errors[0]?.message}`);
  }

  const result: ScanResult = { reads: [], writes: [], secrets: [], starts: [], unresolved: [] };
  const { stringOf, memberMethod, functionMethod } = analyzeBindings(program as unknown as ASTNode);
  const stringArg = (node: ASTNode | undefined): string | undefined =>
    literalString(node) ?? (node ? stringOf(node) : undefined);
  const addRuntimeCall = (method: RuntimeMethod, offset: number, args: ASTNode[]) => {
    if (method === "getSecret" || method === "getSecrets") {
      const vault = stringArg(args[0]);
      const second = args[1];
      const names =
        method === "getSecret"
          ? [stringArg(second)]
          : second?.type === "ArrayExpression"
            ? (second.elements as ASTNode[]).map((e) => stringArg(e))
            : [undefined];
      const resolved = names.filter((n) => n !== undefined);
      if (vault === undefined || resolved.length === 0 || resolved.length !== names.length) {
        result.unresolved.push({ offset, call: method });
        return;
      }
      for (const secret of resolved) result.secrets.push({ offset, vault, name: secret });
      return;
    }
    const target = stringArg(args[0]);
    if (target === undefined) {
      result.unresolved.push({ offset, call: method });
      return;
    }
    result.starts.push({
      offset,
      kind: method === "startWorkflow" ? "workflow" : "job",
      name: target,
    });
  };

  const isCallee = (node: ASTNode, parents: readonly ASTNode[]) => {
    let child = node;
    for (const parent of parents.toReversed()) {
      if (parent.type === "ParenthesizedExpression") {
        child = parent;
        continue;
      }
      return parent.type === "CallExpression" && parent.callee === child;
    }
    return false;
  };

  const startsFromLiteralRead = (node: ASTNode): boolean => {
    let root: ASTNode | undefined;
    for (let current = node; ;) {
      if (current.type === "CallExpression") {
        root = current;
        current = current.callee as ASTNode;
      } else if (current.type === "MemberExpression") current = current.object as ASTNode;
      else break;
    }
    const method = root && memberName(root.callee as ASTNode);
    return (
      !!root &&
      !!method &&
      READ_METHODS.has(method.name) &&
      stringArg((root.arguments as ASTNode[])[0]) !== undefined
    );
  };

  const isFunction = (node: ASTNode) =>
    node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";
  const isFunctionScope = (node: ASTNode) =>
    isFunction(node) || node.type === "FunctionDeclaration";

  const returnedValues = (fn: ASTNode): ASTNode[] => {
    const body = fn.body as ASTNode;
    if (body.type !== "BlockStatement") return [body];
    const values: ASTNode[] = [];
    walkAst(body, (node, parents) => {
      if (node.type !== "ReturnStatement" || parents.some(isFunctionScope)) return;
      values.push(node.argument as ASTNode);
    });
    return values;
  };

  const isProvenSubquery = (node: ASTNode | undefined): boolean => {
    if (!node) return false;
    if (node.type === "ParenthesizedExpression")
      return isProvenSubquery(node.expression as ASTNode);
    if (isFunction(node)) {
      const values = returnedValues(node);
      return values.length > 0 && values.every(isProvenSubquery);
    }
    if (node.type !== "CallExpression") return false;
    const callee = node.callee as ASTNode;
    return memberName(callee)?.name === "as" && startsFromLiteralRead(callee.object as ASTNode);
  };

  walkAst(program, (node, parents) => {
    if (node.type === "MemberExpression" && !isCallee(node, parents)) {
      const member = memberName(node);
      const reached = member && memberMethod(member.name, member.object);
      if (member && reached)
        result.unresolved.push({ offset: member.offset, call: reached.method });
      return;
    }
    if (node.type !== "CallExpression") return;
    const callee = node.callee as ASTNode;
    const args = node.arguments as ASTNode[];
    const fn = functionMethod(callee);
    if (fn) {
      const offset = callee.start as number;
      if (fn.certain) addRuntimeCall(fn.method, offset, args);
      else result.unresolved.push({ offset, call: fn.method });
      return;
    }
    const member = memberName(callee);
    if (!member) return;
    const { name, offset } = member;

    if (READ_METHODS.has(name) || WRITE_METHODS.has(name)) {
      const target = result[READ_METHODS.has(name) ? "reads" : "writes"];
      const first = args[0];
      const elements = first?.type === "ArrayExpression" ? (first.elements as ASTNode[]) : [first];
      const candidates = READ_METHODS.has(name)
        ? elements.filter((c) => !isProvenSubquery(c))
        : elements;
      if (candidates.length === 0) return;
      const tables = candidates.map((c) =>
        c?.type === "SpreadElement" ? undefined : tableName(stringArg(c)),
      );
      const resolved = tables.filter((t) => t !== undefined);
      for (const table of resolved) target.push({ offset, table });
      if (resolved.length !== tables.length) result.unresolved.push({ offset, call: name });
      return;
    }
    const reached = memberMethod(name, member.object);
    if (reached?.certain) addRuntimeCall(reached.method, offset, args);
    else if (reached) result.unresolved.push({ offset, call: reached.method });
  });

  for (const hits of [
    result.reads,
    result.writes,
    result.secrets,
    result.starts,
    result.unresolved,
  ]) {
    hits.sort((a, b) => a.offset - b.offset);
  }
  return result;
}
