import * as path from "pathe";
import picomatch from "picomatch";
import {
  arrayElements,
  callArguments,
  entryKey,
  hasDynamicKey,
  literalText,
  objectEntries,
  pairValue,
  unwrapExpression,
} from "../ast-grep-helpers";
import { SOURCE_EXTENSIONS } from "../walk-files";
import {
  calleeName,
  defaultExportOf,
  entryValue,
  resolveExpression,
  resolveString,
  evaluatesToObject,
  withTypeOperators,
  withoutTypeOperators,
  type ConfigModule,
} from "./config-module";
import { machineUserAmbiguity, type GroupFacts } from "./sections";
import { addProperty, applyEdits, replaceNode, type TextEdit } from "./text";
import type { ModuleCache, Report, SourceModule } from "./project";
import type { SgNode } from "@ast-grep/napi";

const IDP_TRIGGERS: ReadonlySet<string> = new Set([
  "idpUserCreatedTrigger",
  "idpUserUpdatedTrigger",
  "idpUserDeletedTrigger",
  "idpUserTrigger",
]);
const AUTH_TRIGGERS: ReadonlySet<string> = new Set([
  "authAccessTokenIssuedTrigger",
  "authAccessTokenRefreshedTrigger",
  "authAccessTokenRevokedTrigger",
  "authAccessTokenTrigger",
]);
const OPERATION_KINDS_WITH_INVOKER: ReadonlySet<string> = new Set([
  "function",
  "jobFunction",
  "graphql",
  "workflow",
]);

/** The argument that is the input, by the method that starts a workflow or job. */
const INPUT_POSITIONS: ReadonlyMap<string, number> = new Map([
  ["start", 0],
  ["startWorkflow", 1],
  ["execJobFunction", 1],
]);
/** Expressions that only compose the data written in them. */
const DATA_EXPRESSIONS: ReadonlySet<string> = new Set([
  "pair",
  "object",
  "array",
  "spread_element",
  "parenthesized_expression",
  "as_expression",
  "satisfies_expression",
  "non_null_expression",
  "ternary_expression",
  "binary_expression",
]);

/** The service an executor trigger names, which a merge with several of them makes it name. */
type TriggerService = {
  calls: ReadonlySet<string>;
  option: "idp" | "auth";
  singular: string;
  plural: string;
  count: (facts: GroupFacts) => number;
  service: (context: MemberContext) => string | null;
};

const TRIGGER_SERVICES: readonly TriggerService[] = [
  {
    calls: IDP_TRIGGERS,
    option: "idp",
    singular: "IdP",
    plural: "IdPs",
    count: (facts) => facts.idpCount,
    service: (context) => context.idpName,
  },
  {
    calls: AUTH_TRIGGERS,
    option: "auth",
    singular: "Auth service",
    plural: "Auth services",
    count: (facts) => facts.authCount,
    service: (context) => context.authName,
  },
];

/** What a merged config's functions relied on its config for. */
export type MemberContext = {
  member: ConfigModule;
  /** The Auth service the config used, its own or an external one. */
  authName: string | null;
  /** The first IdP the config listed. */
  idpName: string | null;
};

type FilesPatterns = { patterns: string[]; ignores: string[] };

function patternsOf(service: SgNode | null): FilesPatterns {
  const result: FilesPatterns = { patterns: [], ignores: [] };
  if (service?.kind() !== "object") return result;
  for (const entry of objectEntries(service)) {
    const key = entryKey(entry);
    const value = entry.kind() === "pair" ? pairValue(entry) : null;
    if (value?.kind() !== "array") continue;
    const literals = arrayElements(value).flatMap((element) => literalText(element) ?? []);
    if (key === "files" || key === "job_files") result.patterns.push(...literals);
    else if (key === "ignores" || key === "job_ignores") result.ignores.push(...literals);
  }
  return result;
}

function servicesOf(
  member: ConfigModule,
  keys: readonly string[],
): Array<{ key: string; namespace: string | null; service: SgNode | null }> {
  return member.entries.flatMap((entry) => {
    if (entry.key === null || !keys.includes(entry.key) || !entry.value) return [];
    if (entry.key === "db" || entry.key === "resolver") {
      if (entry.value.kind() !== "object") return [];
      return objectEntries(entry.value).map((namespace) => ({
        key: entry.key!,
        namespace:
          member.services.find(
            (ref) => ref.node.range().start.index === namespace.range().start.index,
          )?.name ?? null,
        service: namespace.kind() === "pair" ? pairValue(namespace) : null,
      }));
    }
    return [{ key: entry.key, namespace: null, service: entry.value }];
  });
}

/**
 * The project files a service config's files patterns select, as the SDK reads them from the config's directory.
 * @param paths - Project-relative paths of the project's files
 * @param dir - Project-relative directory of the config
 * @param patterns - The service's patterns
 * @returns The selected project-relative paths
 */
function selectFiles(paths: readonly string[], dir: string, patterns: FilesPatterns): string[] {
  const matchers = patterns.patterns.map((pattern) => {
    const negated = pattern.startsWith("!");
    return {
      negated,
      match: picomatch((negated ? pattern.slice(1) : pattern).replace(/^\.\//u, ""), { dot: true }),
    };
  });
  const ignored = patterns.ignores.map((pattern) =>
    picomatch(pattern.replace(/^\.\//u, ""), { dot: true }),
  );
  return paths.filter((file) => {
    if (!SOURCE_EXTENSIONS.has(path.extname(file))) return false;
    const relative = path.relative(`/${dir}`, `/${file}`);
    let selected = false;
    for (const matcher of matchers) if (matcher.match(relative)) selected = !matcher.negated;
    return selected && !ignored.some((match) => match(relative));
  });
}

/**
 * The function files a config's resolver namespaces, executors, and workflows select.
 * @param cache - Module cache of the project
 * @param member - The config
 * @returns Project-relative paths
 */
function functionFiles(cache: ModuleCache, member: ConfigModule): string[] {
  return [
    ...new Set(
      servicesOf(member, ["resolver", "executor", "workflow"]).flatMap(({ service }) =>
        selectFiles(cache.project.paths, member.dir, patternsOf(service)),
      ),
    ),
  ];
}

function objectKind(cache: ModuleCache, module: SourceModule, object: SgNode): string | null {
  const kind = objectEntries(object).find((entry) => entryKey(entry) === "kind");
  return kind ? resolveString(cache, module, entryValue(kind)) : null;
}

function takesInvoker(call: SgNode, position: number): boolean {
  const name = calleeName(call);
  return name === "createResolver" || (name === "start" && position === 1);
}

function argumentPosition(call: SgNode, written: SgNode): number {
  return callArguments(call).findIndex(
    (argument) => argument.range().start.index === written.range().start.index,
  );
}

function argumentUse(expression: SgNode): "sets" | "passed" | null {
  const written = withTypeOperators(expression);
  const parent = written.parent();
  if (parent?.kind() !== "arguments") return null;
  const call = parent.parent()!;
  return takesInvoker(call, argumentPosition(call, written)) ? "sets" : "passed";
}

function referencesTo(module: SourceModule, declared: SgNode): SgNode[] {
  return module.root
    .findAll({ rule: { any: [{ kind: "identifier" }, { kind: "shorthand_property_identifier" }] } })
    .filter(
      (reference) =>
        reference.text() === declared.text() &&
        reference.range().start.index !== declared.range().start.index,
    );
}

function inputPosition(call: SgNode): number | undefined {
  if (call.children()[0]?.kind() !== "member_expression") return undefined;
  return INPUT_POSITIONS.get(calleeName(call) ?? "");
}

type InputUse = "only" | "partly" | null;

/**
 * Whether an expression is part of the input of a call that starts a workflow or job, also through
 * a variable it initializes.
 * @param module - Module the expression appears in
 * @param expression - The expression
 * @param seen - Where the variables already followed are declared
 * @returns Whether it is only that, is partly that and may be used otherwise, or is not
 */
function inputUse(
  module: SourceModule,
  expression: SgNode,
  seen: readonly number[] = [],
): InputUse {
  let use: InputUse = "only";
  let child = expression;
  for (const parent of expression.ancestors()) {
    const kind = String(parent.kind());
    if (kind === "variable_declarator") {
      const variable = variableInputUse(module, parent, seen);
      return variable === "only" ? use : variable;
    }
    const call = kind === "arguments" ? parent.parent()! : null;
    const position = call ? inputPosition(call) : undefined;
    if (call && position !== undefined) {
      return argumentPosition(call, child) === position ? use : null;
    }
    if (!DATA_EXPRESSIONS.has(kind)) use = "partly";
    child = parent;
  }
  return null;
}

function variableInputUse(
  module: SourceModule,
  declarator: SgNode,
  seen: readonly number[],
): InputUse {
  const start = declarator.range().start.index;
  if (seen.includes(start)) return null;
  const uses = referencesTo(module, declarator.children()[0]!).map((reference) =>
    inputUse(module, reference, [...seen, start]),
  );
  if (uses.every((use) => use === null)) return null;
  const exported = declarator.parent()?.parent()?.kind() === "export_statement";
  return !exported && uses.every((use) => use === "only") ? "only" : "partly";
}

/**
 * Whether an `invoker` entry sets the machine user something runs as: in an object whose `kind`
 * names an operation with one, under an `operation` key, or in a `createResolver()` config or the
 * options of a workflow's `.start()`, also through a `const` the module passes to them. It does not
 * in an object with a `kind` that names another operation or that is only the input of a workflow or
 * job, is passed on in an object without a `kind` the module only passes to other calls, and may
 * anywhere else, such as in an object that is an input and may be an operation too.
 * @param cache - Module cache of the project
 * @param module - Module the entry appears in
 * @param entry - The entry
 * @returns Whether it does, does not, is passed to another call, or may
 */
function invokerUse(
  cache: ModuleCache,
  module: SourceModule,
  entry: SgNode,
): "sets" | "no" | "passed" | "may" {
  const object = entry.parent()!;
  const kind = objectKind(cache, module, object);
  const input = inputUse(module, object);
  if (kind !== null) {
    if (!OPERATION_KINDS_WITH_INVOKER.has(kind) || input === "only") return "no";
    return input === null ? "sets" : "may";
  }
  const written = withTypeOperators(object);
  const parent = written.parent()!;
  if (parent.kind() === "pair")
    return input === null && entryKey(parent) === "operation" ? "sets" : "may";
  if (parent.kind() !== "variable_declarator") return argumentUse(written) ?? "may";
  const uses = referencesTo(module, parent.children()[0]!).map((reference) =>
    argumentUse(reference),
  );
  if (uses.includes("sets")) return input === null ? "sets" : "may";
  return uses.length > 0 && uses.every((use) => use === "passed") ? "passed" : "may";
}

/**
 * Rewrite what the merge makes ambiguous in the functions of the merged configs: a string
 * invoker naming a machine user several Auth services define, an IdP or authAccessToken trigger
 * without its service, and a GraphQL operation without its application.
 * @param cache - Module cache of the project
 * @param contexts - The merged configs
 * @param facts - Facts about the merged workspace
 * @returns The rewritten files and the reports for what could not be rewritten
 */
export function rewriteFunctionFiles(
  cache: ModuleCache,
  contexts: readonly MemberContext[],
  facts: GroupFacts,
): { writes: Record<string, string>; findings: Report[] } {
  const owners = new Map<string, MemberContext[]>();
  for (const context of contexts) {
    for (const file of functionFiles(cache, context.member))
      owners.set(file, [...(owners.get(file) ?? []), context]);
  }
  const writes: Record<string, string> = {};
  const findings: Report[] = [];
  for (const [file, fileOwners] of owners) {
    const module = cache.get(file);
    if (!module) continue;
    const edits: TextEdit[] = [];
    const owner = fileOwners.length === 1 ? fileOwners[0]! : null;
    const report = (node: SgNode, message: string) => findings.push({ file, node, message });
    const needs = (
      node: SgNode,
      what: string,
      value: string | null | undefined,
      apply: (value: string) => TextEdit,
    ) => {
      if (!owner)
        report(
          node,
          `Several configs load this file, so the conversion cannot tell which ${what} it means in the merged workspace.`,
        );
      else if (value === null || value === undefined)
        report(
          node,
          `The merged workspace has several of these, and the conversion cannot tell which ${what} this config used.`,
        );
      else edits.push(apply(value));
    };

    if (facts.authCount > 1) {
      for (const pair of module.root.findAll({
        rule: { any: [{ kind: "pair" }, { kind: "shorthand_property_identifier" }] },
      })) {
        if (entryKey(pair) !== "invoker") continue;
        const use = invokerUse(cache, module, pair);
        const value = entryValue(pair);
        const bare = withoutTypeOperators(value);
        if (use === "no" || !value || bare?.kind() === "null" || bare?.kind() === "undefined")
          continue;
        const name = resolveString(cache, module, value);
        if (name === null) {
          if (
            use !== "passed" &&
            !evaluatesToObject(cache, module, value) &&
            machineUserAmbiguity(facts, null) === "unknown"
          ) {
            report(
              pair,
              "The conversion cannot tell whether this invoker names a machine user that several Auth services of the merged workspace define; if it does, write it as { namespace, machineUserName } with the Auth service it belongs to.",
            );
          }
          continue;
        }
        const ambiguity = machineUserAmbiguity(facts, name);
        if (ambiguity === "unknown") {
          report(
            pair,
            `The conversion cannot read every Auth service's machine users, so check whether invoker "${name}" names one that several Auth services define.`,
          );
        }
        if (ambiguity !== "shared") continue;
        if (use !== "sets") {
          report(
            pair,
            `Invoker "${name}" names a machine user several Auth services of the merged workspace define; if it sets the machine user something runs as, write it as { namespace, machineUserName } with the Auth service it belongs to.`,
          );
          continue;
        }
        needs(pair, "Auth service", owner?.authName, (auth) =>
          replaceNode(
            value,
            `${value === pair ? "invoker: " : ""}{ namespace: ${JSON.stringify(auth)}, machineUserName: ${value.text()} }`,
          ),
        );
      }
    }

    for (const call of module.root.findAll({ rule: { kind: "call_expression" } })) {
      const name = calleeName(call);
      const trigger = TRIGGER_SERVICES.find(
        (candidate) => name !== null && candidate.calls.has(name) && candidate.count(facts) > 1,
      );
      if (!trigger) continue;
      const args = call.children().find((child) => child.kind() === "arguments");
      const options = withoutTypeOperators(callArguments(call)[0] ?? null);
      if (
        options?.kind() === "object" &&
        objectEntries(options).some((entry) => entryKey(entry) === trigger.option)
      )
        continue;
      if (options && (options.kind() !== "object" || hasDynamicKey(options))) {
        report(
          call,
          `The merged workspace has several ${trigger.plural}; set \`${trigger.option}\` on this trigger.`,
        );
        continue;
      }
      const property = (service: string) => `${trigger.option}: ${JSON.stringify(service)}`;
      needs(call, trigger.singular, owner && trigger.service(owner), (service) =>
        options
          ? addProperty(module.source, options, property(service))
          : replaceNode(args!, `({ ${property(service)} })`),
      );
    }

    if (facts.appCount > 1) {
      for (const object of module.root.findAll({ rule: { kind: "object" } })) {
        if (objectKind(cache, module, object) !== "graphql") continue;
        if (objectEntries(object).some((entry) => entryKey(entry) === "appName")) continue;
        const input = inputUse(module, object);
        if (input === "only") continue;
        if (input === "partly") {
          report(
            object,
            "The merged workspace has several applications; if this object is a GraphQL operation, set `appName` on it.",
          );
          continue;
        }
        if (hasDynamicKey(object)) {
          report(
            object,
            "The merged workspace has several applications; set `appName` on this GraphQL operation.",
          );
          continue;
        }
        needs(object, "application", owner?.member.appName, (app) =>
          addProperty(module.source, object, `appName: ${JSON.stringify(app)}`),
        );
      }
    }

    if (edits.length > 0) writes[file] = applyEdits(module.source, edits);
  }
  return { writes, findings };
}

const RESOLVER_EXECUTED_TRIGGER = /\bresolverExecutedTrigger\b|(["'`])resolverExecuted\1/u;

function subscribesToResolvers(cache: ModuleCache): boolean {
  return cache.project.paths.some(
    (file) =>
      SOURCE_EXTENSIONS.has(path.extname(file)) &&
      RESOLVER_EXECUTED_TRIGGER.test(cache.project.read(file) ?? ""),
  );
}

/** A name a file defines, or null when the codemod cannot read it, and the node to report it at. */
type DefinedName = { name: string | null; node: SgNode };

function tableNames(cache: ModuleCache, module: SourceModule): DefinedName[] {
  return module.root.findAll({ rule: { kind: "call_expression" } }).flatMap((call) => {
    if (!/\bdb\s*\.\s*(?:table|type)$/u.test(call.children()[0]!.text())) return [];
    const [argument] = callArguments(call);
    const node = argument?.kind() === "array" ? arrayElements(argument)[0] : argument;
    if (!node) return [];
    const name = resolveString(cache, module, node);
    return name === null ? [] : [{ name, node }];
  });
}

function createResolverCalls(node: SgNode): SgNode[] {
  return node
    .findAll({ rule: { kind: "call_expression" } })
    .filter((call) => calleeName(call) === "createResolver");
}

/** The `createResolver()` call that makes a value: the value itself, or the only one in the top-level function of its file that it calls. */
function resolverCall({ value, module }: { value: SgNode; module: SourceModule }): SgNode | null {
  if (value.kind() !== "call_expression") return null;
  if (calleeName(value) === "createResolver") return value;
  const callee = value.children()[0]!.text();
  const declaration = module.root
    .findAll({ rule: { any: [{ kind: "function_declaration" }, { kind: "variable_declarator" }] } })
    .find(
      (candidate) =>
        candidate.field("name")?.text() === callee &&
        !candidate.ancestors().some((ancestor) => ancestor.kind() === "statement_block"),
    );
  const calls = declaration ? createResolverCalls(declaration) : [];
  return calls.length === 1 ? calls[0]! : null;
}

const NOT_A_RESOLVER = /function|class|_declaration|array|string|number/u;

/**
 * The name of the resolver a file exports as its default, the only export the CLI reads: of a
 * `createResolver()` call, also in a function of the file, or of an object.
 */
function resolverNames(cache: ModuleCache, module: SourceModule): DefinedName[] {
  const value = defaultExportOf(module.root)?.value;
  const specifier = value
    ? null
    : module.root.find({ rule: { kind: "export_specifier", regex: "\\bdefault['\"]?$" } });
  if (specifier?.parent()?.parent()?.field("source")) return [{ name: null, node: specifier }];
  const exported = value ?? specifier?.field("name");
  if (!exported) return [];
  const resolver = resolveExpression(cache, module, unwrapExpression(exported));
  if (resolver && NOT_A_RESOLVER.test(String(resolver.value.kind()))) return [];
  const isObject = resolver?.value.kind() === "object";
  const call = resolver && resolverCall(resolver);
  const options = isObject
    ? resolver
    : call && resolveExpression(cache, resolver.module, callArguments(call)[0] ?? null);
  const entryOf = (key: string) =>
    options?.value.kind() === "object"
      ? objectEntries(options.value).findLast(
          (candidate) => candidate.kind() === "spread_element" || entryKey(candidate) === key,
        )
      : undefined;
  if (isObject && !entryOf("operation")) return [];
  const entry = entryOf("name");
  if (!options || !entry) return [{ name: null, node: exported }];
  const node = options.module === module ? entry : exported;
  return [{ name: resolveString(cache, options.module, entryValue(entry)), node }];
}

type NamespaceName = DefinedName & { namespace: string; file: string };

function namespaceNames(
  cache: ModuleCache,
  members: readonly ConfigModule[],
  key: "db" | "resolver",
  namesOf: (cache: ModuleCache, module: SourceModule) => DefinedName[],
): NamespaceName[] {
  return members.flatMap((member) =>
    servicesOf(member, [key]).flatMap(({ namespace, service }) => {
      if (namespace === null) return [];
      return selectFiles(cache.project.paths, member.dir, patternsOf(service)).flatMap((file) => {
        const module = cache.get(file);
        if (!module) return [];
        return namesOf(cache, module).map((defined) => ({ ...defined, namespace, file }));
      });
    }),
  );
}

function repeatedNames(
  names: readonly NamespaceName[],
  problem: (name: string, namespaces: readonly string[]) => string,
): Report[] {
  const firstNamespaces = new Map<string, string>();
  return names.flatMap(({ name, namespace, file, node }) => {
    if (name === null) return [];
    const first = firstNamespaces.get(name);
    if (first === undefined) firstNamespaces.set(name, namespace);
    if (first === undefined || first === namespace) return [];
    return [
      {
        file,
        node,
        message: `Namespaces ${first} and ${namespace} both define ${name}, ${problem(name, [first, namespace])}`,
      },
    ];
  });
}

function unreadResolverNames(resolvers: readonly NamespaceName[]): Report[] {
  if (new Set(resolvers.map(({ namespace }) => namespace)).size < 2) return [];
  const unread = new Map(
    resolvers.filter(({ name }) => name === null).map(({ file, node }) => [file, node]),
  );
  return [...unread].map(([file, node]) => ({
    file,
    node,
    message:
      "The codemod cannot read the `name` of this resolver. If another namespace defines a resolver of the same name, a resolverExecutedTrigger() that names it without `namespace` subscribes to the first of them. Add `namespace` to it.",
  }));
}

/**
 * Report TailorDB type names that two namespaces of the merged workspace both use, which a record
 * trigger or `userProfile` has to name with its namespace, and, when an executor subscribes to
 * resolvers, resolver names that two namespaces both use, which its trigger has to name the same way.
 * @param cache - Module cache of the project
 * @param members - The merged configs
 * @returns The reports, at the second definition, or at a resolver whose name the codemod cannot read
 */
export function reportDuplicateNames(
  cache: ModuleCache,
  members: readonly ConfigModule[],
): Report[] {
  const types = namespaceNames(cache, members, "db", tableNames);
  const resolvers = subscribesToResolvers(cache)
    ? namespaceNames(cache, members, "resolver", resolverNames)
    : [];
  return [
    ...repeatedNames(
      types,
      (name, namespaces) =>
        `so a record trigger or \`userProfile\` that names ${name} without \`namespace\` fails, and seedPlugin names its data files ${namespaces.map((namespace) => `${namespace}.${name}.jsonl`).join(" and ")}. Add \`namespace\` where they name ${name}, and move any seed data to those files.`,
    ),
    ...repeatedNames(
      resolvers,
      (name) =>
        `so a resolverExecutedTrigger() that names ${name} without \`namespace\` subscribes to the first of them. Add \`namespace\` to it.`,
    ),
    ...unreadResolverNames(resolvers),
  ];
}
