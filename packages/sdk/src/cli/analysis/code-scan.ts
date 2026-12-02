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

type StartMethod = "startWorkflow" | "execJobFunction";
const START_METHODS: readonly StartMethod[] = ["startWorkflow", "execJobFunction"];

interface Binding {
  value: string | undefined;
  constant: boolean;
  mutated: boolean;
  /**
   * Start methods of a constant object that forwards them to the workflow runtime, each
   * with the identifier naming its forwarding function when the object does not hold it inline.
   */
  startMethods?: Map<StartMethod, ASTNode | undefined>;
  /** Start method a constant function was destructured from such an object. */
  startFunction?: { method: StartMethod; forwarder: ASTNode | undefined };
  /** Start method a function bound here forwards its own arguments to on the workflow runtime. */
  forwards?: StartMethod;
  /** A constant arrow function returning the workflow runtime, e.g. `() => globalThis.tailor.workflow`. */
  runtimeAccessor?: boolean;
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

function propertyKey(property: ASTNode): string | undefined {
  if (property.type !== "Property" || property.computed) return undefined;
  const key = property.key as ASTNode;
  return key.type === "Identifier" ? (key.name as string) : literalString(key);
}

function isRuntimeAccessor(node: ASTNode | null | undefined): boolean {
  return (
    node?.type === "ArrowFunctionExpression" &&
    node.expression === true &&
    isWorkflowRuntime(node.body as ASTNode)
  );
}

function returnedExpression(fn: ASTNode | null | undefined): ASTNode | undefined {
  if (!fn || !FUNCTION_TYPES.has(fn.type as string) || fn.generator) return undefined;
  const body = fn.body as ASTNode;
  if (fn.type === "ArrowFunctionExpression" && fn.expression) return body;
  const statements = body.body as ASTNode[];
  const [statement] = statements;
  return statements.length === 1 && statement?.type === "ReturnStatement"
    ? ((statement.argument as ASTNode | null) ?? undefined)
    : undefined;
}

/**
 * Whether a function passes its own arguments to the workflow runtime's same-named method:
 * `(...e) => api().startWorkflow(...e)` with `api` a runtime accessor, or
 * `(name, args) => globalThis.tailor.workflow.startWorkflow(name, args)`, also written as a
 * function whose body is that single `return`.
 * @param value - Function to check
 * @param method - Start method the function must forward to
 * @param scope - Scope the function is evaluated in
 * @returns Whether a call of the function starts what its first argument names
 */
function forwardsToRuntime(
  value: ASTNode | null | undefined,
  method: StartMethod,
  scope: Scope,
): boolean {
  const body = returnedExpression(value);
  const member = body?.type === "CallExpression" ? memberName(body.callee as ASTNode) : undefined;
  if (!value || !body || member?.name !== method) return false;

  const params = value.params as ASTNode[];
  const paramNames = params.flatMap((param) => patternNames(param).map((id) => id.name));
  const ownName = (value.id as ASTNode | null | undefined)?.name;
  if (ownName !== undefined) paramNames.push(ownName);
  const receiver = member.object;
  const accessor = receiver.callee as ASTNode | undefined;
  const isRuntime =
    isWorkflowRuntime(receiver) ||
    (receiver.type === "CallExpression" &&
      (receiver.arguments as ASTNode[]).length === 0 &&
      accessor?.type === "Identifier" &&
      !paramNames.includes(accessor.name) &&
      lookup(scope, accessor.name as string)?.runtimeAccessor === true);
  if (!isRuntime) return false;

  const [param] = params;
  const args = body.arguments as ASTNode[];
  const [arg] = args;
  if (param?.type === "RestElement") {
    const rest = param.argument as ASTNode;
    const spread = arg?.type === "SpreadElement" ? (arg.argument as ASTNode) : undefined;
    return (
      params.length === 1 &&
      args.length === 1 &&
      rest.type === "Identifier" &&
      spread?.type === "Identifier" &&
      spread.name === rest.name
    );
  }
  return param?.type === "Identifier" && arg?.type === "Identifier" && arg.name === param.name;
}

function forwardedMethod(fn: ASTNode | null | undefined, scope: Scope): StartMethod | undefined {
  const body = returnedExpression(fn);
  const member = body?.type === "CallExpression" ? memberName(body.callee as ASTNode) : undefined;
  return START_METHODS.find((m) => m === member?.name && forwardsToRuntime(fn, m, scope));
}

/**
 * Start methods an object literal forwards to the workflow runtime, as the public runtime
 * `workflow` wrapper does: `{ startWorkflow: (...args) => api().startWorkflow(...args) }`,
 * or `{ startWorkflow }` naming such a function. A named function is only a candidate
 * here; whether its binding forwards is checked once every binding is known.
 * @param node - Initializer of a declaration
 * @param scope - Scope the initializer is evaluated in
 * @returns The forwarded start methods; undefined when the value is not such an object
 */
function forwardedStartMethods(
  node: ASTNode | null | undefined,
  scope: Scope,
): Map<StartMethod, ASTNode | undefined> | undefined {
  if (node?.type === "Identifier") {
    const binding = lookup(scope, node.name as string);
    return binding?.constant ? binding.startMethods : undefined;
  }
  if (node?.type !== "ObjectExpression") return undefined;
  const methods = new Map<StartMethod, ASTNode | undefined>();
  for (const property of node.properties as ASTNode[]) {
    const method = START_METHODS.find((m) => m === propertyKey(property));
    const value = property.value as ASTNode | undefined;
    if (!method) continue;
    if (value?.type === "Identifier") methods.set(method, value);
    else if (forwardsToRuntime(value, method, scope)) methods.set(method, undefined);
  }
  return methods.size > 0 ? methods : undefined;
}

/**
 * Map identifier references to the string they hold when their binding is a variable
 * initialized with a string literal and never written again, and to the runtime start
 * methods they forward when their binding is a constant runtime `workflow` wrapper.
 * @param program - Parsed module
 * @returns Resolvers for an Identifier node; undefined when the value is not statically known,
 * and whether an identifier names a function written once that forwards a start method
 */
function staticBindings(program: ASTNode): {
  stringOf: (identifier: ASTNode) => string | undefined;
  bindingOf: (identifier: ASTNode) => Binding | undefined;
  forwards: (forwarder: ASTNode | undefined, method: StartMethod) => boolean;
} {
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
      if (existing) {
        existing.value = undefined;
        existing.mutated = true;
      } else if (scope.params?.bindings.has(name))
        scope.bindings.set(name, { value: undefined, constant, mutated: true });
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
          const methods =
            kind === "const"
              ? forwardedStartMethods(declarator.init as ASTNode | undefined, scope)
              : undefined;
          const forwards =
            id.type === "Identifier" && !loopHeads.has(node)
              ? forwardedMethod(declarator.init as ASTNode | undefined, scope)
              : undefined;
          if (forwards) {
            const binding = target.bindings.get(id.name as string);
            if (binding) binding.forwards = forwards;
          }
          if (id.type === "Identifier" && kind === "const") {
            const binding = target.bindings.get(id.name as string);
            if (binding && methods) binding.startMethods = methods;
            if (binding && isRuntimeAccessor(declarator.init as ASTNode | undefined)) {
              binding.runtimeAccessor = true;
            }
          } else if (methods && id.type === "ObjectPattern") {
            for (const property of id.properties as ASTNode[]) {
              const method = START_METHODS.find((m) => m === propertyKey(property));
              const local = property.value as ASTNode | undefined;
              const binding =
                local?.type === "Identifier"
                  ? target.bindings.get(local.name as string)
                  : undefined;
              if (method && methods.has(method) && binding) {
                binding.startFunction = { method, forwarder: methods.get(method) };
              }
            }
          }
        }
        break;
      }
      case "FunctionDeclaration": {
        const id = node.id as ASTNode | undefined;
        declare(scope, id);
        const binding = id ? scope.bindings.get(id.name as string) : undefined;
        const forwards = forwardedMethod(node, scope);
        if (binding && forwards) binding.forwards = forwards;
        break;
      }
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

  const bindingOf = (identifier: ASTNode) =>
    identifier.type === "Identifier"
      ? lookup(scopeOf.get(identifier), identifier.name as string)
      : undefined;
  return {
    bindingOf,
    forwards: (forwarder, method) => {
      if (!forwarder) return true;
      const binding = bindingOf(forwarder);
      return (
        binding?.forwards === method && (binding.constant || (!binding.mutated && !directEval))
      );
    },
    stringOf: (identifier) => {
      const binding = bindingOf(identifier);
      if (!binding || (!binding.constant && (binding.mutated || directEval))) return undefined;
      return binding.value;
    },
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
  const { stringOf, bindingOf, forwards } = staticBindings(program as unknown as ASTNode);
  const stringArg = (node: ASTNode | undefined): string | undefined =>
    literalString(node) ?? (node ? stringOf(node) : undefined);
  const addStart = (method: StartMethod, offset: number, args: ASTNode[]) => {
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

  const runtimeStartMethod = (name: string, object: ASTNode) => {
    const method = START_METHODS.find((m) => m === name);
    const methods = bindingOf(object)?.startMethods;
    return method &&
      (isWorkflowRuntime(object) || (methods?.has(method) && forwards(methods.get(method), method)))
      ? method
      : undefined;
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

  walkAst(program, (node, parents) => {
    if (node.type === "MemberExpression" && !isCallee(node, parents)) {
      const member = memberName(node);
      const method = member && runtimeStartMethod(member.name, member.object);
      if (member && method) result.unresolved.push({ offset: member.offset, call: method });
      return;
    }
    if (node.type !== "CallExpression") return;
    const callee = node.callee as ASTNode;
    const args = node.arguments as ASTNode[];
    const startFunction = bindingOf(callee)?.startFunction;
    if (startFunction && forwards(startFunction.forwarder, startFunction.method)) {
      addStart(startFunction.method, callee.start as number, args);
      return;
    }
    const member = memberName(callee);
    if (!member) return;
    const { name, offset } = member;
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
    } else {
      const method = runtimeStartMethod(name, member.object);
      if (method) addStart(method, offset, args);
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
