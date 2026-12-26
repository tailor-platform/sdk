import * as path from "pathe";
import {
  arrayElements,
  callArgument,
  callArguments,
  entryKey,
  findImportStatements,
  importBindings,
  isShadowed,
  literalText,
  objectEntries,
  pairValue,
  staticEntries,
  topLevelConst,
  unwrapExpression,
} from "../ast-grep-helpers";
import { findDefineConfigCalls, type DefineConfigCalls } from "../define-config";
import { isTailorConfigPath } from "../plugin-export-bindings";
import { SOURCE_EXTENSIONS } from "../walk-files";
import type { ModuleCache, Report, SourceModule } from "./project";
import type { SgNode } from "@ast-grep/napi";

export const SDK_MODULE = "@tailor-platform/sdk";

/** What the codemods take as something that may keep a `cd` after it from running. */
export const CONDITIONAL_FORMS =
  "branch, loop, function, `{ }` group, heredoc, `[ ... ] &&`, `test ... &&`, `||`, or line ending in `&&` or `\\`";

type ServiceKind = "db" | "resolver" | "auth" | "idp";

/** A service a config defines or declares as external. */
export type ServiceRef = {
  service: ServiceKind;
  /** The service's name, or null when it cannot be read from the source. */
  name: string | null;
  external: boolean;
  /** Where to report the service. */
  node: SgNode;
  /** Expression naming the service in an application's list, such as `"main"`, `sharedDb`, or `auth.name`. */
  nameExpression: string | null;
  /** For an Auth service or IdP: identifies the `defineAuth()` or `defineIdp()` call it comes from, when one is found. */
  definition?: string;
  /** For an Auth service or IdP the config defines: the expression the workspace config keys by name. */
  definitionExpression?: string;
  /** For an Auth service: what its `defineAuth()` call shows, when it can be read. */
  auth?: AuthDefinition;
};

/** What a `defineAuth()` call shows. */
type AuthDefinition = {
  /** Machine user names, or null when `machineUsers` is not an object literal with static keys, or the options may hide it. */
  machineUsers: string[] | null;
  /** Whether it has a `userProfile` and an `idProvider` from a `defineIdp()` IdP (a built-in IdP). */
  builtInIdpUserProfile: boolean;
};

/** One entry of the object passed to `defineConfig()`. */
type ConfigEntry = {
  /** The key, or null for a spread or a computed key. */
  key: string | null;
  node: SgNode;
  /** The value; for a shorthand property, the identifier itself. */
  value: SgNode | null;
};

const CONFIG_FUNCTIONS: ReadonlySet<string> = new Set([
  "defineConfig",
  "defineApp",
  "defineWorkspace",
]);

/** A config that may own the services other configs declare as external. */
export type PossibleOwner = {
  /** Project-relative path. */
  path: string;
  services: ServiceRef[];
  /** Whether it cannot be read, so that it may define any service. */
  unread?: boolean;
};

/** A config whose default export is `defineConfig({ ... })`. */
export type ConfigModule = PossibleOwner & {
  /** Project-relative directory, `.` for the project directory. */
  dir: string;
  module: SourceModule;
  /** The `defineConfig` call. */
  call: SgNode;
  /** The callee of the call: an identifier or `sdk.defineConfig`. */
  callee: SgNode;
  /** The object literal passed to the call. */
  config: SgNode;
  /** The `export default` statement. */
  exportStatement: SgNode;
  entries: ConfigEntry[];
  /** The application name, or null when it cannot be read. */
  appName: string | null;
};

/** The configs of a project. */
export type ConfigScan = {
  configs: ConfigModule[];
  /** Configs that call `defineConfig()` in a form the codemods cannot convert, and other files that call it. */
  unconvertible: Report[];
  /** Project-relative paths of the configs that use `defineApp()` or `defineWorkspace()`. */
  v3Configs: string[];
  /** The `v3Configs`, and the configs that call `defineConfig()` in a form that cannot be converted. */
  unmergeable: PossibleOwner[];
  /** The convertible files that a command may name as configs after a `cd` the codemod cannot read. */
  possiblyNamed: PossibleOwner[];
};

/**
 * Whether a node is a plain identifier reference, including a shorthand property such as `auth` in `{ auth }`.
 * @param node - Node to check
 * @returns Whether it is one
 */
function isIdentifierNode(node: SgNode | null | undefined): node is SgNode {
  return node?.kind() === "identifier" || node?.kind() === "shorthand_property_identifier";
}

/**
 * The value of an object entry: the identifier of a shorthand property, or a pair's value.
 * @param entry - The entry
 * @returns The value, or null for a spread or a method
 */
export function entryValue(entry: SgNode): SgNode | null {
  return entry.kind() === "shorthand_property_identifier" ? entry : pairValue(entry);
}

function entriesOf(object: SgNode): ConfigEntry[] {
  return objectEntries(object).map((node) => ({
    key: entryKey(node),
    node,
    value: entryValue(node),
  }));
}

/** What a name stands for at the top level of a file: the value of a `const`, or the function, class, or enum it declares. */
function topLevelDefinition(root: SgNode, name: string): SgNode | null {
  const declarations = root
    .children()
    .flatMap((statement) =>
      statement.kind() === "export_statement" ? statement.children() : [statement],
    );
  return (
    topLevelConst(root, name) ??
    declarations.find(
      (declaration) =>
        /function|class|enum/u.test(String(declaration.kind())) &&
        declaration.field("name")?.text() === name,
    ) ??
    null
  );
}

/**
 * The value an identifier is initialized with, or the declaration it names, at the top level of its
 * module or of the module it is imported from.
 * @param cache - Module cache
 * @param module - Module the identifier appears in
 * @param identifier - Identifier
 * @returns The initializer or declaration and its module, or null
 */
function resolveBinding(
  cache: ModuleCache,
  module: SourceModule,
  identifier: SgNode,
): { value: SgNode; module: SourceModule } | null {
  if (isShadowed(identifier)) return null;
  const name = identifier.text();
  const local = topLevelDefinition(module.root, name);
  if (local) return { value: local, module };
  for (const statement of findImportStatements(module.root)) {
    for (const binding of importBindings(statement)) {
      if (binding.localName !== name || binding.importedName === undefined) continue;
      const target = cache.resolve(module.path, binding.source);
      const imported = target === null ? null : cache.get(target);
      if (!imported) return null;
      const value = topLevelDefinition(imported.root, binding.importedName);
      return value ? { value, module: imported } : null;
    }
  }
  return null;
}

/**
 * Read the expression a node evaluates to: the node itself, or what a `const` is initialized with,
 * without the `as` and `satisfies` written around it, or the declaration of a function, class, or
 * enum.
 * @param cache - Module cache
 * @param module - Module the node appears in
 * @param node - Node to read
 * @returns The expression or declaration and its module, or null
 */
export function resolveExpression(
  cache: ModuleCache,
  module: SourceModule,
  node: SgNode | null,
): { value: SgNode; module: SourceModule } | null {
  const inner = withoutTypeOperators(node);
  const found = isIdentifierNode(inner)
    ? resolveBinding(cache, module, inner)
    : { value: inner, module };
  const value = withoutTypeOperators(found?.value ?? null);
  return found && value && { value, module: found.module };
}

const TYPE_OPERATORS: ReadonlySet<string> = new Set(["as_expression", "satisfies_expression"]);

/**
 * A node without the `as` and `satisfies` expressions written around it.
 * @param node - Node to narrow
 * @returns The expression inside them, or the node
 */
export function withoutTypeOperators(node: SgNode | null): SgNode | null {
  return node && TYPE_OPERATORS.has(String(node.kind()))
    ? withoutTypeOperators(node.children()[0] ?? null)
    : node;
}

/**
 * A node with the `as` and `satisfies` expressions written around it.
 * @param node - Node to widen
 * @returns The outermost of those expressions, or the node
 */
export function withTypeOperators(node: SgNode): SgNode {
  const parent = node.parent();
  return parent && TYPE_OPERATORS.has(String(parent.kind())) ? withTypeOperators(parent) : node;
}

/**
 * Whether a node evaluates to an object literal: written as one, or a `const` initialized with
 * one, also through `as` or `satisfies`.
 * @param cache - Module cache
 * @param module - Module the node appears in
 * @param node - Node to read
 * @returns Whether it does
 */
export function evaluatesToObject(
  cache: ModuleCache,
  module: SourceModule,
  node: SgNode | null,
): boolean {
  return resolveExpression(cache, module, node)?.value.kind() === "object";
}

/**
 * Read a string a node evaluates to: a literal, or a `const` initialized with one, also through
 * `as` or `satisfies`.
 * @param cache - Module cache
 * @param module - Module the node appears in
 * @param node - Node to read
 * @returns The string, or null
 */
export function resolveString(
  cache: ModuleCache,
  module: SourceModule,
  node: SgNode | null,
): string | null {
  return literalText(resolveExpression(cache, module, node)?.value);
}

/**
 * The name a call's callee ends with: `f` for `f()` and `a.b.f()`.
 * @param call - The call expression
 * @returns The name, or null for another callee
 */
export function calleeName(call: SgNode): string | null {
  const callee = call.children()[0];
  if (callee?.kind() === "identifier") return callee.text();
  if (callee?.kind() === "member_expression") return callee.children().at(-1)?.text() ?? null;
  return null;
}

/** A `defineAuth()` or `defineIdp()` call a node evaluates to, with its module. */
function definitionCall(
  cache: ModuleCache,
  module: SourceModule,
  node: SgNode,
  functionName: string,
): { call: SgNode; module: SourceModule; id: string } | null {
  const found = (call: SgNode, { path: file }: SourceModule) =>
    `${file}:${call.range().start.index}`;
  if (node.kind() === "call_expression" && calleeName(node) === functionName) {
    return { call: node, module, id: found(node, module) };
  }
  if (!isIdentifierNode(node)) return null;
  const binding = resolveBinding(cache, module, node);
  if (!binding) return null;
  return binding.value.kind() === "call_expression" && calleeName(binding.value) === functionName
    ? { ...binding, call: binding.value, id: found(binding.value, binding.module) }
    : null;
}

function objectEntryValue(object: SgNode | undefined, key: string): SgNode | null {
  if (object?.kind() !== "object") return null;
  const entry = objectEntries(object).find((candidate) => entryKey(candidate) === key);
  return entry ? entryValue(entry) : null;
}

function isExternalObject(node: SgNode | null): boolean {
  return objectEntryValue(node ?? undefined, "external")?.text() === "true";
}

function authDefinition(cache: ModuleCache, module: SourceModule, call: SgNode): AuthDefinition {
  const options = callArguments(call)[1];
  const machineUsers = objectEntryValue(options, "machineUsers");
  const idProvider = objectEntryValue(options, "idProvider");
  const providerOwner =
    idProvider?.kind() === "call_expression" && calleeName(idProvider) === "provider"
      ? idProvider.children()[0]?.children()[0]
      : undefined;
  return {
    machineUsers:
      machineUsers === null && staticEntries(options) !== null
        ? []
        : (staticEntries(machineUsers)?.map((entry) => entryKey(entry)!) ?? null),
    builtInIdpUserProfile:
      objectEntryValue(options, "userProfile") !== null &&
      providerOwner !== undefined &&
      definitionCall(cache, module, providerOwner, "defineIdp") !== null,
  };
}

function namespaceRefs(
  cache: ModuleCache,
  module: SourceModule,
  service: "db" | "resolver",
  { value, node }: ConfigEntry,
): ServiceRef[] {
  const unread = (at: SgNode): ServiceRef => ({
    service,
    name: null,
    external: false,
    node: at,
    nameExpression: null,
  });
  const held = isIdentifierNode(value) ? resolveBinding(cache, module, value) : { value, module };
  const object = withoutTypeOperators(held?.value ?? null);
  if (!held || object?.kind() !== "object") return [unread(node)];
  const refs = objectEntries(object).flatMap((written): ServiceRef[] => {
    const entry = object === value ? written : node;
    if (written.kind() === "spread_element") {
      const spread = unwrapExpression(written.children().at(-1) ?? null);
      return namespaceRefs(cache, held.module, service, {
        key: null,
        node: entry,
        value: spread,
      }).map((ref) => ({ ...ref, node: entry }));
    }
    const isExternal = isExternalObject(
      resolveExpression(cache, held.module, entryValue(written))?.value ?? null,
    );
    if (written.kind() === "shorthand_property_identifier") {
      const name = written.text();
      return [
        {
          service,
          name,
          external: isExternal,
          node: entry,
          nameExpression: JSON.stringify(name),
        },
      ];
    }
    const key = written.children()[0]!;
    let name: string | null;
    let nameExpression: string | null;
    if (key.kind() === "computed_property_name") {
      const expression = key.children().find((child) => !["[", "]"].includes(String(child.kind())));
      name = resolveString(cache, held.module, expression ?? null);
      nameExpression = expression?.text() ?? null;
    } else {
      name = entryKey(written);
      nameExpression = name === null ? null : JSON.stringify(name);
    }
    return [{ service, name, external: isExternal, node: entry, nameExpression }];
  });
  return refs.filter(
    ({ name }, index) => name === null || refs.findLastIndex((ref) => ref.name === name) === index,
  );
}

function authOrIdpRef(
  cache: ModuleCache,
  module: SourceModule,
  service: "auth" | "idp",
  value: SgNode,
  node: SgNode,
): ServiceRef {
  const functionName = service === "auth" ? "defineAuth" : "defineIdp";
  if (value.kind() === "object") {
    const name = resolveString(cache, module, objectEntryValue(value, "name"));
    return {
      service,
      name,
      external: isExternalObject(value),
      node,
      nameExpression: name === null ? null : JSON.stringify(name),
    };
  }
  if (
    service === "auth" &&
    value.kind() === "call_expression" &&
    calleeName(value) === "asExternal"
  ) {
    const owner = value.children()[0]?.children()[0];
    const definition = owner && definitionCall(cache, module, owner, functionName);
    return {
      service,
      name: definition
        ? resolveString(cache, definition.module, callArguments(definition.call)[0] ?? null)
        : null,
      external: true,
      node,
      nameExpression: isIdentifierNode(owner) ? `${owner.text()}.name` : null,
      ...(definition ? { definition: definition.id } : {}),
    };
  }
  const definition = definitionCall(cache, module, value, functionName);
  const name = definition
    ? resolveString(cache, definition.module, callArguments(definition.call)[0] ?? null)
    : null;
  const nameExpression = isIdentifierNode(value)
    ? `${value.text()}.name`
    : name === null
      ? null
      : JSON.stringify(name);
  return {
    service,
    name,
    external: false,
    node,
    nameExpression,
    definitionExpression: value.text(),
    ...(definition ? { definition: definition.id } : {}),
    ...(service === "auth" && definition
      ? { auth: authDefinition(cache, definition.module, definition.call) }
      : {}),
  };
}

function serviceRefs(
  cache: ModuleCache,
  module: SourceModule,
  entries: ConfigEntry[],
): ServiceRef[] {
  return entries.flatMap((entry): ServiceRef[] => {
    if (!entry.value) return [];
    switch (entry.key) {
      case "db":
      case "resolver":
        return namespaceRefs(cache, module, entry.key, entry);
      case "auth":
        return [authOrIdpRef(cache, module, "auth", entry.value, entry.node)];
      case "idp": {
        if (entry.value.kind() !== "array") {
          return [authOrIdpRef(cache, module, "idp", entry.value, entry.node)];
        }
        return arrayElements(entry.value).map((element) =>
          authOrIdpRef(cache, module, "idp", element, element),
        );
      }
      default:
        return [];
    }
  });
}

function callNode(call: DefineConfigCalls["calls"][number]): SgNode {
  return "config" in call ? (call.config.parent()?.parent() ?? call.config) : call.node;
}

/** The `export default` statement of a file and the expression it exports; an `export { x as default }` is not one. */
export function defaultExportOf(root: SgNode): { statement: SgNode; value: SgNode } | null {
  for (const statement of root.children()) {
    if (statement.kind() !== "export_statement") continue;
    const children = statement.children();
    if (!children.some((child) => child.kind() === "default")) continue;
    const value = children.find(
      (child) => !["export", "default", ";", "comment"].includes(String(child.kind())),
    );
    return value ? { statement, value } : null;
  }
  return null;
}

/**
 * Read a `defineConfig()` config from source text.
 * @param cache - Module cache of the project, for the modules the config imports
 * @param file - Project-relative path of the config
 * @param source - The config's source text
 * @returns The config, a report when it calls `defineConfig()` in a form that cannot be converted, or null when it does not call it
 */
export function parseConfigModule(
  cache: ModuleCache,
  file: string,
  source: string,
): ConfigModule | Report | null {
  const found = findDefineConfigCalls(source, file);
  if (!found || found.calls.length === 0) return null;
  const module: SourceModule = { path: file, source, root: found.root };
  const exported = defaultExportOf(found.root);
  const call = found.calls.find(
    (candidate) =>
      "config" in candidate &&
      exported?.value.kind() === "call_expression" &&
      callArgument(exported.value)?.range().start.index === candidate.config.range().start.index,
  );
  if (!exported || !call || !("config" in call)) {
    const first = found.calls[0]!;
    return {
      file,
      node: callNode(first),
      message:
        "The config is not exported as `export default defineConfig({ ... })`, so it was not converted.",
    };
  }
  const entries = entriesOf(call.config);
  const nameEntry = entries.find((entry) => entry.key === "name");
  return {
    path: file,
    dir: path.dirname(file),
    module,
    call: exported.value,
    callee: exported.value.children()[0]!,
    config: call.config,
    exportStatement: exported.statement,
    entries,
    appName: resolveString(cache, module, nameEntry?.value ?? null),
    services: serviceRefs(cache, module, entries),
  };
}

function unmergeableConfig(cache: ModuleCache, file: string): PossibleOwner {
  const module = cache.get(file);
  const objects = (module?.root.findAll({ rule: { kind: "call_expression" } }) ?? [])
    .filter((call) => CONFIG_FUNCTIONS.has(calleeName(call) ?? ""))
    .map((call) => withoutTypeOperators(callArgument(call)));
  const entries = objects.flatMap((object) =>
    object?.kind() === "object" ? entriesOf(object) : [],
  );
  return {
    path: file,
    services: module ? serviceRefs(cache, module, entries) : [],
    unread: entries.length === 0,
  };
}

function callOutsideConfigs(cache: ModuleCache, file: string): Report | null {
  if (!SOURCE_EXTENSIONS.has(path.extname(file))) return null;
  const source = cache.project.read(file);
  const call = source ? findDefineConfigCalls(source, file)?.calls[0] : undefined;
  if (!call) return null;
  return {
    file,
    node: callNode(call),
    message: `This calls defineConfig(), which v3 removes, but the codemod did not find the file named as a config in the forms it follows, so it was not converted: \`-c <path>\` or \`TAILOR_CONFIG_PATH\` in a package.json script or workflow, after any \`cd\` to a relative path in the same script or step, with no ${CONDITIONAL_FORMS} before it, \`TAILOR_CONFIG_PATH\` in a \`.env\` file, or a \`tailor setup ci\` target. If you deploy it, undo the changes of this run, add a package.json script that deploys it (\`tailor deploy -c <this file>\`), and run \`tailor upgrade\` again with the same \`--from\`. Otherwise rewrite the call by hand.`,
  };
}

function usesV3Functions(source: string): boolean {
  return source.includes(SDK_MODULE) && /\bdefine(?:App|Workspace)\b/u.test(source);
}

/**
 * Find the configs of a project: its `tailor.config.*` files and the files that scripts,
 * workflows, and the lock name as configs. Every other file that calls the SDK's `defineConfig()`
 * is reported.
 * @param cache - Module cache of the project
 * @param paths - Project-relative paths that scripts, workflows, and the lock name
 * @param paths.named - Those they name as configs
 * @param paths.possiblyNamed - Those they may name after a `cd` the codemod cannot read
 * @returns The convertible `defineConfig()` configs, the reports for the others, and the configs that already use what replaces `defineConfig()`
 */
export function scanConfigs(
  cache: ModuleCache,
  { named, possiblyNamed }: { named: readonly string[]; possiblyNamed: readonly string[] },
): ConfigScan {
  const scan: ConfigScan = {
    configs: [],
    unconvertible: [],
    v3Configs: [],
    unmergeable: [],
    possiblyNamed: [],
  };
  const paths = new Set(cache.project.paths);
  const candidates = new Set([
    ...cache.project.paths.filter((file) => isTailorConfigPath(file)),
    ...named.filter((file) => paths.has(file)),
  ]);
  for (const file of [...candidates].toSorted()) {
    const source = cache.project.read(file);
    if (source === undefined) continue;
    const config = parseConfigModule(cache, file, source);
    if (config === null) {
      if (usesV3Functions(source)) {
        scan.v3Configs.push(file);
        scan.unmergeable.push(unmergeableConfig(cache, file));
      }
      continue;
    }
    if ("message" in config) {
      scan.unconvertible.push(config);
      scan.unmergeable.push(unmergeableConfig(cache, file));
    } else scan.configs.push(config);
  }
  for (const file of cache.project.paths) {
    if (candidates.has(file)) continue;
    const report = callOutsideConfigs(cache, file);
    if (report) scan.unconvertible.push(report);
    if (!possiblyNamed.includes(file)) continue;
    const source = cache.project.read(file) ?? "";
    const config = parseConfigModule(cache, file, source);
    if (config && !("message" in config)) scan.possiblyNamed.push(config);
    else if (config || usesV3Functions(source)) {
      scan.unmergeable.push(unmergeableConfig(cache, file));
    }
  }
  return scan;
}
