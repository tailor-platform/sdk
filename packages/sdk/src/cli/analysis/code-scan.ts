import { parseSync } from "oxc-parser";
import { internalError } from "#/cli/shared/errors";
import { walkAst } from "../services/workflow/ast-walk";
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

function literalString(node: ASTNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    const quasis = node.quasis as { value: { cooked?: string | null } }[];
    const expressions = node.expressions as unknown[];
    if (expressions.length === 0 && quasis.length === 1)
      return quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

function tableName(value: string | undefined): string | undefined {
  return value?.trim().split(/\s+/)[0] || undefined;
}

interface Binding {
  value: string | undefined;
  constant: boolean;
  mutated: boolean;
}

interface Scope {
  parent: Scope | undefined;
  hoists: boolean;
  bindings: Map<string, Binding>;
  params?: Scope;
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function patternNames(node: ASTNode | null | undefined, names: ASTNode[] = []): ASTNode[] {
  switch (node?.type) {
    case "Identifier":
      names.push(node);
      break;
    case "ParenthesizedExpression":
      patternNames(node.expression as ASTNode, names);
      break;
    case "ObjectPattern":
      for (const property of node.properties as ASTNode[]) {
        patternNames(
          (property.type === "RestElement" ? property : property.value) as ASTNode,
          names,
        );
      }
      break;
    case "ArrayPattern":
      for (const element of node.elements as (ASTNode | null)[]) patternNames(element, names);
      break;
    case "AssignmentPattern":
      patternNames(node.left as ASTNode, names);
      break;
    case "RestElement":
      patternNames(node.argument as ASTNode, names);
  }
  return names;
}

function lookup(scope: Scope | undefined, name: string): Binding | undefined {
  for (let s = scope; s; s = s.parent) {
    const binding = s.bindings.get(name);
    if (binding) return binding;
  }
  return undefined;
}

/**
 * Map identifier references to the string they hold when their binding is a variable
 * initialized with a string literal and never written again.
 * @param program - Parsed module
 * @returns Resolver for an Identifier node; undefined when the value is not statically known
 */
function constantStrings(program: ASTNode): (identifier: ASTNode) => string | undefined {
  const scopeOf = new Map<ASTNode, Scope>();
  const writes: { identifier: ASTNode; scope: Scope }[] = [];
  const loopHeads = new Set<ASTNode>();
  let directEval = false;

  const newScope = (parent: Scope, hoists: boolean): Scope => ({
    parent,
    hoists,
    bindings: new Map(),
  });
  const hoistTarget = (scope: Scope): Scope =>
    scope.hoists || !scope.parent ? scope : hoistTarget(scope.parent);
  const declare = (
    scope: Scope,
    id: ASTNode | null | undefined,
    value?: string,
    constant = false,
  ) => {
    for (const identifier of patternNames(id)) {
      const name = identifier.name as string;
      const existing = scope.bindings.get(name);
      if (existing) existing.value = undefined;
      else if (scope.params?.bindings.has(name))
        scope.bindings.set(name, { value: undefined, constant, mutated: false });
      else scope.bindings.set(name, { value, constant, mutated: false });
    }
  };

  function walk(node: ASTNode, scope: Scope): void {
    let inner = scope;
    let childScope = (_key: string) => inner;
    switch (node.type) {
      case "Identifier":
        scopeOf.set(node, scope);
        return;
      case "ImportDeclaration":
        for (const specifier of node.specifiers as ASTNode[])
          declare(scope, specifier.local as ASTNode);
        return;
      case "VariableDeclaration": {
        const kind = node.kind as string;
        const target = kind === "var" ? hoistTarget(scope) : scope;
        for (const declarator of node.declarations as ASTNode[]) {
          const id = declarator.id as ASTNode;
          const value =
            !loopHeads.has(node) &&
            id.type === "Identifier" &&
            ["const", "let", "var"].includes(kind)
              ? literalString(declarator.init as ASTNode | undefined)
              : undefined;
          declare(target, id, value, kind === "const");
        }
        break;
      }
      case "FunctionDeclaration":
      case "ClassDeclaration":
        declare(scope, node.id as ASTNode | undefined);
        break;
      case "AssignmentExpression":
        for (const identifier of patternNames(node.left as ASTNode))
          writes.push({ identifier, scope });
        break;
      case "UpdateExpression":
        for (const identifier of patternNames(node.argument as ASTNode))
          writes.push({ identifier, scope });
        break;
      case "CallExpression": {
        let callee = node.callee as ASTNode;
        while (callee.type === "ParenthesizedExpression") callee = callee.expression as ASTNode;
        if (callee.type === "Identifier" && callee.name === "eval") directEval = true;
        break;
      }
    }

    if (node.type === "StaticBlock" || FUNCTION_TYPES.has(node.type as string)) {
      inner = newScope(scope, true);
      if (node.type === "FunctionExpression") declare(inner, node.id as ASTNode | undefined);
      for (const param of (node.params as ASTNode[] | undefined) ?? []) declare(inner, param);
      const params = inner;
      const body: Scope = { ...newScope(params, true), params };
      childScope = (key) => (key === "body" ? body : params);
    } else if (
      ["BlockStatement", "SwitchStatement", "CatchClause", "ClassExpression"].includes(
        node.type as string,
      )
    ) {
      inner = newScope(scope, false);
      if (node.type === "CatchClause") declare(inner, node.param as ASTNode | undefined);
      if (node.type === "ClassExpression") declare(inner, node.id as ASTNode | undefined);
      if (node.type === "SwitchStatement") childScope = (key) => (key === "cases" ? inner : scope);
    } else if (["ForStatement", "ForInStatement", "ForOfStatement"].includes(node.type as string)) {
      inner = newScope(scope, false);
      const head = (node.init ?? node.left) as ASTNode | undefined;
      if (head?.type === "VariableDeclaration") loopHeads.add(head);
      else if (head && node.type !== "ForStatement") {
        for (const identifier of patternNames(head)) writes.push({ identifier, scope });
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child)
          if (item && typeof item === "object") walk(item as ASTNode, childScope(key));
      } else if (child && typeof child === "object") {
        walk(child as ASTNode, childScope(key));
      }
    }
  }

  walk(program, { parent: undefined, hoists: true, bindings: new Map() });
  for (const { identifier, scope } of writes) {
    const binding = lookup(scope, identifier.name as string);
    if (binding) binding.mutated = true;
  }

  return (identifier) => {
    if (identifier.type !== "Identifier") return undefined;
    const binding = lookup(scopeOf.get(identifier), identifier.name as string);
    if (!binding || (!binding.constant && (binding.mutated || directEval))) return undefined;
    return binding.value;
  };
}

function memberName(
  callee: ASTNode,
): { name: string; offset: number; object: ASTNode } | undefined {
  if (callee.type !== "MemberExpression") return undefined;
  const property = callee.property as ASTNode;
  const name = callee.computed ? literalString(property) : (property.name as string | undefined);
  if (name === undefined || (!callee.computed && property.type !== "Identifier")) return undefined;
  return {
    name,
    offset: property.start as number,
    object: callee.object as ASTNode,
  };
}

function isWorkflowRuntime(object: ASTNode): boolean {
  if (object.type !== "MemberExpression" || object.computed) return false;
  const property = object.property as ASTNode;
  return property.type === "Identifier" && property.name === "workflow";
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
  const resolveConstant = constantStrings(program as unknown as ASTNode);
  const stringArg = (node: ASTNode | undefined): string | undefined =>
    literalString(node) ?? (node ? resolveConstant(node) : undefined);

  walkAst(program, (node) => {
    if (node.type !== "CallExpression") return;
    const member = memberName(node.callee as ASTNode);
    if (!member) return;
    const { name, offset } = member;
    const args = node.arguments as ASTNode[];
    const unresolve = () => result.unresolved.push({ offset, call: name });

    if (READ_METHODS.has(name) || WRITE_METHODS.has(name)) {
      const target = result[READ_METHODS.has(name) ? "reads" : "writes"];
      const first = args[0];
      const candidates =
        first?.type === "ArrayExpression" ? (first.elements as ASTNode[]) : [first];
      const tables = candidates.map((c) =>
        c?.type === "SpreadElement" ? undefined : tableName(stringArg(c)),
      );
      const resolved = tables.filter((t) => t !== undefined);
      if (resolved.length === 0 || resolved.length !== tables.length) {
        unresolve();
        return;
      }
      for (const table of resolved) target.push({ offset, table });
    } else if (name === "getSecret" || name === "getSecrets") {
      const vault = stringArg(args[0]);
      const second = args[1];
      const names =
        name === "getSecret"
          ? [stringArg(second)]
          : second?.type === "ArrayExpression"
            ? (second.elements as ASTNode[]).map((e) => stringArg(e))
            : [undefined];
      const resolved = names.filter((n) => n !== undefined);
      if (vault === undefined || resolved.length === 0 || resolved.length !== names.length) {
        unresolve();
        return;
      }
      for (const secret of resolved) result.secrets.push({ offset, vault, name: secret });
    } else if (
      (name === "startWorkflow" || name === "execJobFunction") &&
      isWorkflowRuntime(member.object)
    ) {
      const target = stringArg(args[0]);
      if (target === undefined) {
        unresolve();
        return;
      }
      result.starts.push({
        offset,
        kind: name === "startWorkflow" ? "workflow" : "job",
        name: target,
      });
    }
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
