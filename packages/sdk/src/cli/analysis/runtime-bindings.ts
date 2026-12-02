import type { ASTNode } from "../services/workflow/ast-utils";

type StartMethod = "startWorkflow" | "execJobFunction";
type SecretMethod = "getSecret" | "getSecrets";
export type RuntimeMethod = StartMethod | SecretMethod;

const START_METHODS: readonly StartMethod[] = ["startWorkflow", "execJobFunction"];
const SECRET_METHODS: readonly SecretMethod[] = ["getSecret", "getSecrets"];
const RUNTIME_METHODS: readonly RuntimeMethod[] = [...START_METHODS, ...SECRET_METHODS];

/** Platform runtime service each method belongs to, and how many leading arguments name its target. */
const METHOD_TARGETS: Record<RuntimeMethod, { service: string; args: number }> = {
  startWorkflow: { service: "workflow", args: 1 },
  execJobFunction: { service: "workflow", args: 1 },
  getSecret: { service: "secretmanager", args: 2 },
  getSecrets: { service: "secretmanager", args: 2 },
};

interface Binding {
  value: string | undefined;
  constant: boolean;
  mutated: boolean;
  /**
   * Runtime methods of a constant object that forwards them to the platform runtime, each
   * with the identifier naming its forwarding function when the object does not hold it inline.
   */
  wrapperMethods?: Map<RuntimeMethod, ASTNode | undefined>;
  /**
   * Runtime method a constant function was destructured from such an object; not certain when
   * it was reached through an object built by a call, such as a bundled namespace import.
   */
  wrapperFunction?: { method: RuntimeMethod; forwarder: ASTNode | undefined; certain: boolean };
  /** Runtime method a function bound here forwards its own arguments to on the platform runtime. */
  forwards?: RuntimeMethod;
  /** Service returned by a constant arrow function such as `() => globalThis.tailor.workflow`. */
  runtimeAccessor?: string;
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

/**
 * The string a literal or an expression-free template literal holds.
 * @param node - Expression to read
 * @returns The string; undefined for any other expression
 */
export function literalString(node: ASTNode | undefined): string | undefined {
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

/**
 * The statically known property name of a member expression.
 * @param callee - Expression to read
 * @returns Property name, the string offset of the property, and the receiver
 */
export function memberName(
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

function staticName(node: ASTNode, name: string): boolean {
  if (node.type !== "MemberExpression" || node.computed) return false;
  const property = node.property as ASTNode;
  return property.type === "Identifier" && property.name === name;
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

export interface ProgramBindings {
  /** The string an identifier holds when its binding is a string constant never written again. */
  stringOf: (identifier: ASTNode) => string | undefined;
  /**
   * The platform runtime method `object.name` reaches: a method of the platform global
   * (`globalThis.tailor.workflow`, or `tailor.workflow` with `tailor` unbound), or of a
   * constant object that forwards it there.
   */
  memberMethod: (name: string, object: ASTNode) => RuntimeMethod | undefined;
  /** The platform runtime method a callee identifier was destructured from such an object. */
  functionMethod: (callee: ASTNode) => { method: RuntimeMethod; certain: boolean } | undefined;
}

/**
 * Analyze the bindings of a module: identifiers bound to a variable initialized with a string
 * literal and never written again, and objects and functions that forward to the platform
 * runtime the way the public runtime wrappers do (`workflow`, `secretmanager`).
 * @param program - Parsed module
 * @returns Resolvers for identifiers and member expressions
 */
export function analyzeBindings(program: ASTNode): ProgramBindings {
  const scopeOf = new Map<ASTNode, Scope>();
  const writes: { identifier: ASTNode; scope: Scope }[] = [];
  const loopHeads = new Set<ASTNode>();
  const declarations: { node: ASTNode; scope: Scope; target: Scope; constant: boolean }[] = [];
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
          if (!loopHeads.has(node)) {
            declarations.push({ node: declarator, scope, target, constant: kind === "const" });
          }
        }
        break;
      }
      case "FunctionDeclaration":
        declare(scope, node.id as ASTNode | undefined);
        declarations.push({ node, scope, target: scope, constant: false });
        break;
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
  const isFree = (node: ASTNode, name: string) =>
    node.type === "Identifier" && node.name === name && bindingOf(node) === undefined;

  /**
   * Whether an expression is the platform runtime service: `globalThis.tailor.<service>`, or
   * `tailor.<service>` with `tailor` bound nowhere in the module.
   * @param node - Expression to check
   * @param service - Runtime service name
   * @returns Whether the expression is that service of the platform global
   */
  const isPlatformRuntime = (node: ASTNode, service: string): boolean => {
    if (!staticName(node, service)) return false;
    const root = node.object as ASTNode;
    return (
      isFree(root, "tailor") ||
      (staticName(root, "tailor") && isFree(root.object as ASTNode, "globalThis"))
    );
  };

  const runtimeAccessor = (node: ASTNode | null | undefined): string | undefined => {
    if (node?.type !== "ArrowFunctionExpression" || node.expression !== true) return undefined;
    const body = node.body as ASTNode;
    return Object.values(METHOD_TARGETS)
      .map((t) => t.service)
      .find((service) => isPlatformRuntime(body, service));
  };

  /**
   * Whether a function passes its own arguments to the platform runtime's same-named method:
   * `(...e) => api().startWorkflow(...e)` with `api` a runtime accessor of that service, or
   * `(vault, name) => globalThis.tailor.secretmanager.getSecret(vault, name)`, also written as
   * a function whose body is that single `return`. Named parameters must be passed through in
   * order for every argument that names the target.
   * @param value - Function to check
   * @param method - Runtime method the function must forward to
   * @param scope - Scope the function is evaluated in
   * @returns Whether a call of the function reaches what its arguments name
   */
  const forwardsToRuntime = (
    value: ASTNode | null | undefined,
    method: RuntimeMethod,
    scope: Scope,
  ): boolean => {
    const body = returnedExpression(value);
    const member = body?.type === "CallExpression" ? memberName(body.callee as ASTNode) : undefined;
    if (!value || !body || member?.name !== method) return false;

    const { service, args: targetArgs } = METHOD_TARGETS[method];
    const params = value.params as ASTNode[];
    const paramNames = params.flatMap((param) => patternNames(param).map((id) => id.name));
    const ownName = (value.id as ASTNode | null | undefined)?.name;
    if (ownName !== undefined) paramNames.push(ownName);
    const receiver = member.object;
    const accessor = receiver.callee as ASTNode | undefined;
    const isRuntime =
      isPlatformRuntime(receiver, service) ||
      (receiver.type === "CallExpression" &&
        (receiver.arguments as ASTNode[]).length === 0 &&
        accessor?.type === "Identifier" &&
        !paramNames.includes(accessor.name) &&
        lookup(scope, accessor.name as string)?.runtimeAccessor === service);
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
    return Array.from({ length: targetArgs }, (_, i) => [params[i], args[i]]).every(
      ([p, a]) => p?.type === "Identifier" && a?.type === "Identifier" && a.name === p.name,
    );
  };

  const forwardedMethod = (fn: ASTNode | null | undefined, scope: Scope) => {
    const body = returnedExpression(fn);
    const member = body?.type === "CallExpression" ? memberName(body.callee as ASTNode) : undefined;
    return RUNTIME_METHODS.find((m) => m === member?.name && forwardsToRuntime(fn, m, scope));
  };

  /**
   * Runtime methods an object literal forwards to the platform runtime, as the public runtime
   * wrappers do: `{ startWorkflow: (...args) => api().startWorkflow(...args) }`, or
   * `{ getSecret }` naming such a function. A named function is only a candidate here;
   * whether its binding forwards is checked when a call is resolved.
   * @param node - Initializer of a declaration
   * @param scope - Scope the initializer is evaluated in
   * @returns The forwarded methods; undefined when the value is not such an object
   */
  const forwardedMethods = (
    node: ASTNode | null | undefined,
    scope: Scope,
  ): Map<RuntimeMethod, ASTNode | undefined> | undefined => {
    if (node?.type === "Identifier") {
      const binding = lookup(scope, node.name as string);
      return binding?.constant ? binding.wrapperMethods : undefined;
    }
    if (node?.type !== "ObjectExpression") return undefined;
    const methods = new Map<RuntimeMethod, ASTNode | undefined>();
    for (const property of node.properties as ASTNode[]) {
      const method = RUNTIME_METHODS.find((m) => m === propertyKey(property));
      const value = property.value as ASTNode | undefined;
      if (!method) continue;
      if (value?.type === "Identifier") methods.set(method, value);
      else if (forwardsToRuntime(value, method, scope)) methods.set(method, undefined);
    }
    return methods.size > 0 ? methods : undefined;
  };

  /**
   * The value a bundled namespace object built by a call exposes under a key:
   * `ns({ secretmanager: () => s })` exposes `s` under `secretmanager`.
   * @param node - Initializer of a declaration
   * @param key - Property destructured from it
   * @returns The identifier returned by the property's getter
   */
  const namespaceMember = (node: ASTNode | null | undefined, key: string | undefined) => {
    const [entries] = node?.type === "CallExpression" ? (node.arguments as ASTNode[]) : [];
    if (entries?.type !== "ObjectExpression") return undefined;
    const property = (entries.properties as ASTNode[]).find((p) => propertyKey(p) === key);
    const getter = property?.value as ASTNode | undefined;
    const body = getter?.body as ASTNode | undefined;
    return getter?.type === "ArrowFunctionExpression" &&
      (getter.params as ASTNode[]).length === 0 &&
      body?.type === "Identifier"
      ? body
      : undefined;
  };

  const destructure = (
    pattern: ASTNode,
    init: ASTNode | null | undefined,
    scope: Scope,
    target: Scope,
    certain: boolean,
  ) => {
    const methods = forwardedMethods(init, scope);
    for (const property of pattern.properties as ASTNode[]) {
      const key = propertyKey(property);
      const local = property.value as ASTNode | undefined;
      const method = RUNTIME_METHODS.find((m) => m === key);
      if (methods && method && methods.has(method) && local?.type === "Identifier") {
        const binding = target.bindings.get(local.name as string);
        if (binding) binding.wrapperFunction = { method, forwarder: methods.get(method), certain };
      } else if (!methods && local?.type === "ObjectPattern") {
        const member = namespaceMember(init, key);
        if (member) destructure(local, member, scope, target, false);
      }
    }
  };

  for (const { node, scope, target, constant } of declarations) {
    if (node.type === "FunctionDeclaration") {
      const id = node.id as ASTNode | undefined;
      const binding = id ? scope.bindings.get(id.name as string) : undefined;
      const forwards = forwardedMethod(node, scope);
      if (binding && forwards) binding.forwards = forwards;
      continue;
    }
    const id = node.id as ASTNode;
    const init = node.init as ASTNode | undefined;
    if (id.type === "Identifier") {
      const binding = target.bindings.get(id.name as string);
      if (!binding) continue;
      const forwards = forwardedMethod(init, scope);
      if (forwards) binding.forwards = forwards;
      if (!constant) continue;
      const methods = forwardedMethods(init, scope);
      if (methods) binding.wrapperMethods = methods;
      const accessor = runtimeAccessor(init);
      if (accessor) binding.runtimeAccessor = accessor;
    } else if (id.type === "ObjectPattern" && constant) {
      destructure(id, init, scope, target, true);
    }
  }

  const forwards = (forwarder: ASTNode | undefined, method: RuntimeMethod) => {
    if (!forwarder) return true;
    const binding = bindingOf(forwarder);
    return binding?.forwards === method && (binding.constant || (!binding.mutated && !directEval));
  };

  return {
    stringOf: (identifier) => {
      const binding = bindingOf(identifier);
      if (!binding || (!binding.constant && (binding.mutated || directEval))) return undefined;
      return binding.value;
    },
    memberMethod: (name, object) => {
      const method = RUNTIME_METHODS.find((m) => m === name);
      if (!method) return undefined;
      if (isPlatformRuntime(object, METHOD_TARGETS[method].service)) return method;
      const methods = bindingOf(object)?.wrapperMethods;
      return methods?.has(method) && forwards(methods.get(method), method) ? method : undefined;
    },
    functionMethod: (callee) => {
      const fn = bindingOf(callee)?.wrapperFunction;
      return fn && forwards(fn.forwarder, fn.method)
        ? { method: fn.method, certain: fn.certain }
        : undefined;
    },
  };
}
