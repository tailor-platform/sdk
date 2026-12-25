import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import * as rolldown from "rolldown";
import { transformSync } from "rolldown/utils";
import { getModuleExportName, isTailorSdkSource } from "#/cli/services/workflow/ast-utils";
import { PLATFORM_SCRIPT_GLOBALS } from "#/utils/es-builtins";
import { getNodeBuiltinMessage, isNodeBuiltinImport } from "#/utils/node-builtins";
import { syntaxKey } from "#/utils/script-expr";
import { TS_TRANSFORM_OPTIONS } from "../ts-hook.mjs";
import { collectTopLevelNames, walkBindingAware } from "./binding-aware-walk";
import { createBundleLog } from "./bundle-log";
import { findUndefinedReferences } from "./free-variables";
import {
  createPlatformBundleDefinePlugin,
  type PlatformBundleDefaults,
} from "./platform-bundle-plugin";
import { createTsconfigPathsPlugin } from "./tsconfig-paths-plugin";
import { createVirtualEntry } from "./virtual-entry";
import type { ExpressionStatement, Node, Program } from "@oxc-project/types";

/** Binding found in the source file: either an import or a top-level declaration */
export type SourceBinding = {
  name: string;
  /** The original source text of the import/declaration statement */
  sourceText: string;
  kind: "import" | "declaration";
};

/**
 * Collect top-level bindings (imports and declarations) from a TypeScript source file.
 * @param sourceFilePath - Absolute path to the source file.
 * @returns Map of binding name to SourceBinding.
 */
export function collectSourceBindings(sourceFilePath: string): Map<string, SourceBinding> {
  const source = readFileSync(sourceFilePath, "utf-8");
  const { program } = parseSync(sourceFilePath, source);
  const bindings = new Map<string, SourceBinding>();

  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration") {
      const importDecl = stmt;
      const text = source.slice(importDecl.start, importDecl.end);
      for (const spec of importDecl.specifiers) {
        bindings.set(spec.local.name, {
          name: spec.local.name,
          sourceText: text,
          kind: "import",
        });
      }
    } else if (stmt.type === "VariableDeclaration") {
      const varDecl = stmt;
      const text = source.slice(varDecl.start, varDecl.end);
      for (const decl of varDecl.declarations) {
        if (decl.id.type === "Identifier") {
          bindings.set(decl.id.name, { name: decl.id.name, sourceText: text, kind: "declaration" });
        }
      }
    } else if (stmt.type === "FunctionDeclaration") {
      const funcDecl = stmt;
      if (funcDecl.id) {
        const text = source.slice(funcDecl.start, funcDecl.end);
        bindings.set(funcDecl.id.name, {
          name: funcDecl.id.name,
          sourceText: text,
          kind: "declaration",
        });
      }
    } else if (stmt.type === "ExportNamedDeclaration") {
      const exportDecl = stmt;
      const innerDecl = exportDecl.declaration;
      if (!innerDecl) continue;

      if (innerDecl.type === "VariableDeclaration") {
        const varDecl = innerDecl;
        // Slice only the inner declaration (without export keyword) so it is valid standalone
        const text = source.slice(varDecl.start, varDecl.end);
        for (const decl of varDecl.declarations) {
          if (decl.id.type === "Identifier") {
            bindings.set(decl.id.name, {
              name: decl.id.name,
              sourceText: text,
              kind: "declaration",
            });
          }
        }
      } else if (innerDecl.type === "FunctionDeclaration") {
        const funcDecl = innerDecl;
        if (funcDecl.id) {
          const text = source.slice(funcDecl.start, funcDecl.end);
          bindings.set(funcDecl.id.name, {
            name: funcDecl.id.name,
            sourceText: text,
            kind: "declaration",
          });
        }
      }
    }
  }

  return bindings;
}

function parseScript(code: string): Program {
  return parseSync("_.js", code, { preserveParens: false }).program;
}

// A loaded file has its types removed and its enum members inlined.
function transpileFile(sourceFilePath: string): string {
  const source = readFileSync(sourceFilePath, "utf-8");
  return transformSync(sourceFilePath, source, TS_TRANSFORM_OPTIONS).code;
}

/** Names at the top level of a file, without those that are only types. */
export interface TopLevelNames {
  /** Names the file declares */
  declared: ReadonlySet<string>;
  /** Names that hide a global from the functions of the file: the declared and the imported ones */
  hiding: ReadonlySet<string>;
}

/**
 * Collect the names at the top level of a file. An import that gives the platform's own global, such
 * as `crypto` of `node:crypto` or the SDK's `Temporal`, does not hide that global.
 * @param sourceFilePath - Path to the file
 * @returns The names
 */
export function readTopLevelNames(sourceFilePath: string): TopLevelNames {
  const program = parseScript(transpileFile(sourceFilePath));
  // The transpiled file has no enum of which every member is inlined.
  const { body } = parseSync(sourceFilePath, readFileSync(sourceFilePath, "utf-8")).program;
  const enums = body.flatMap((statement) =>
    statement.type === "TSEnumDeclaration" && !statement.declare ? [statement.id.name] : [],
  );
  const declared = collectTopLevelNames(program).union(new Set(enums));
  const imported = program.body.flatMap((statement) => {
    if (statement.type !== "ImportDeclaration") return [];
    const from = statement.source.value;
    if (isNodeBuiltinImport(from)) return [];
    const names = statement.specifiers.map(({ local }) => local.name);
    return from === "@tailor-platform/sdk/runtime"
      ? names.filter((name) => name !== "Temporal")
      : names;
  });
  return { declared, hiding: declared.union(new Set(imported)) };
}

/**
 * Resolve all bindings needed by a function, recursively including
 * dependencies of top-level declarations.
 * @param freeVars - Set of free variable names extracted from the function.
 * @param sourceBindings - Available bindings from the source file, in its order.
 * @returns The needed import statements and declaration texts, in the order of the file, and the names read on the way that have no binding, globals among them.
 */
export function resolveNeededBindings(
  freeVars: Set<string>,
  sourceBindings: Map<string, SourceBinding>,
): { imports: string[]; declarations: string[]; unresolved: string[] } {
  const unresolved: string[] = [];
  const resolved = new Set<string>();

  const resolveVars = (vars: Set<string>): void => {
    for (const varName of vars) {
      if (resolved.has(varName)) continue;
      resolved.add(varName);

      const binding = sourceBindings.get(varName);
      if (!binding) {
        unresolved.push(varName);
        continue;
      }

      if (binding.kind === "declaration") {
        const { code } = transformSync("_.ts", binding.sourceText, TS_TRANSFORM_OPTIONS);
        resolveVars(
          findUndefinedReferences(code, { includeGuardedReferences: true, builtins: new Set() }),
        );
      }
    }
  };

  resolveVars(freeVars);

  const textsOf = (kind: SourceBinding["kind"]): string[] => {
    const needed = [...sourceBindings.values()].filter(
      (binding) => binding.kind === kind && resolved.has(binding.name),
    );
    return [...new Set(needed.map(({ sourceText }) => sourceText))];
  };
  return { imports: textsOf("import"), declarations: textsOf("declaration"), unresolved };
}

/**
 * Build entry file content from already-resolved imports and declarations.
 * @param imports - Import statement texts.
 * @param declarations - Declaration statement texts.
 * @param fnSource - The function source code.
 * @param multiArg - Whether the function accepts multiple arguments (spread via `...args`).
 * @returns Entry file content string.
 */
export function buildMinimalEntryFromResolved(
  imports: string[],
  declarations: string[],
  fnSource: string,
  multiArg = false,
): string {
  // These names hide those of the file from the function, so they are ones no file uses.
  const lines = [
    ...imports,
    ...declarations,
    multiArg
      ? `function __tailorMain(...__tailorArgs) { return (${fnSource})(...__tailorArgs); }`
      : `function __tailorMain(__tailorInput) { return (${fnSource})(__tailorInput); }`,
    "export { __tailorMain as main };",
  ];
  return lines.join("\n");
}

/** Where the names that a function of a file takes from outside itself come from. */
export interface OutsideNameOrigins {
  /** Names that a scope around the function binds below the top level of the file, such as a parameter. */
  enclosing: ReadonlySet<string>;
  /** Names that nothing in the file binds for the function. */
  globals: ReadonlySet<string>;
}

function functionKey(node: unknown): string {
  const { params, body } = node as { params?: unknown; body?: unknown };
  return syntaxKey([params, body]);
}

// The names that each function and the scopes around it bind below the top level, by functionKey().
function indexEnclosingNames(
  code: string,
  names: ReadonlySet<string>,
): Map<string, ReadonlySet<string>> {
  const index = new Map<string, ReadonlySet<string>>();
  walkBindingAware(parseScript(code), names, (node, shadowedNames) => {
    if (
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration"
    ) {
      const key = functionKey(node);
      index.set(key, shadowedNames.union(index.get(key) ?? new Set()));
    }
  });
  return index;
}

function loadedFunctionKey(fnSource: string): string {
  const [statement] = parseScript(`(${fnSource});`).body;
  return functionKey((statement as ExpressionStatement).expression);
}

/** A loaded function, and the names it takes from outside itself. */
export interface LoadedFunction {
  /** Source of the function, as an expression */
  source: string;
  outsideNames: ReadonlySet<string>;
}

/**
 * For each loaded function, find the names it takes from outside itself that a scope around it binds
 * below the top level of the file, such as a parameter of the function that creates it. When the file
 * has several functions of the same syntax, a name that one of them takes this way counts.
 * @param functions - The loaded functions
 * @param sourceFilePath - File that may define the functions
 * @returns The names for each function, or undefined for one that the file does not define
 */
export function findEnclosingNames(
  functions: readonly LoadedFunction[],
  sourceFilePath: string,
): (ReadonlySet<string> | undefined)[] {
  const names = new Set(functions.flatMap(({ outsideNames }) => [...outsideNames]));
  if (names.size === 0) return functions.map(() => names);
  const index = indexEnclosingNames(transpileFile(sourceFilePath), names);
  return functions.map(({ source, outsideNames }) =>
    index.get(loadedFunctionKey(source))?.intersection(outsideNames),
  );
}

/**
 * Find a loaded function in a file by its syntax, and where the names it takes from outside come
 * from. The function may come from another file, whose names this one says nothing about.
 * @param fnSource - Source of the loaded function, as an expression
 * @param sourceFilePath - File that may define the function
 * @param names - Names the function takes from outside itself
 * @returns Where the names come from, or undefined when the file does not define the function
 */
export function findOutsideNameOrigins(
  fnSource: string,
  sourceFilePath: string,
  names: ReadonlySet<string>,
): OutsideNameOrigins | undefined {
  const code = transpileFile(sourceFilePath);
  const enclosing = indexEnclosingNames(code, names).get(loadedFunctionKey(fnSource));
  if (!enclosing) return undefined;

  const unbound = findUndefinedReferences(code, {
    includeGuardedReferences: true,
    builtins: new Set(),
  });
  const globals = [...names].filter((name) => unbound.has(name) && !enclosing.has(name));
  return { enclosing, globals: new Set(globals) };
}

interface FileValues {
  /** Values of the file's `const` and function declarations, with the default export as `default` */
  values: ReadonlyMap<string, Node>;
  /** Names that the file imports from the SDK */
  sdkImports: ReadonlySet<string>;
}

function readFileValues(program: Program): FileValues {
  const values = new Map<string, Node>();
  const sdkImports = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration" && isTailorSdkSource(statement.source.value)) {
      for (const { local } of statement.specifiers) sdkImports.add(local.name);
    }
    if (statement.type === "ExportDefaultDeclaration") values.set("default", statement.declaration);
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const { local, exported } of statement.specifiers) {
        if (getModuleExportName(exported) === "default") values.set("default", local);
      }
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      values.set(declaration.id.name, declaration);
    }
    if (declaration?.type === "VariableDeclaration" && declaration.kind === "const") {
      for (const { id, init } of declaration.declarations) {
        if (id.type === "Identifier" && init) values.set(id.name, init);
      }
    }
  }
  return { values, sdkImports };
}

// Returns undefined for an object without the property, and the last node for one it cannot follow.
function findValue(node: Node, path: readonly string[], file: FileValues): Node | undefined {
  switch (node.type) {
    case "Identifier": {
      const value = file.values.get(node.name);
      return value ? findValue(value, path, file) : node;
    }
    case "CallExpression": {
      const { callee, arguments: args } = node;
      const called = callee.type === "MemberExpression" ? callee.object : callee;
      const isSdkCall = called.type === "Identifier" && file.sdkImports.has(called.name);
      return isSdkCall && args[0] ? findValue(args[0], path, file) : node;
    }
    case "ObjectExpression": {
      const [name, ...rest] = path;
      for (const property of node.properties.toReversed()) {
        if (property.type === "Property" && property.computed) return property;
        const value =
          property.type === "SpreadElement"
            ? findValue(property.argument, path, file)
            : getModuleExportName(property.key) === name
              ? findValue(property.value, rest, file)
              : undefined;
        if (value) return value;
      }
      return undefined;
    }
    default:
      return node;
  }
}

/**
 * Check whether a file writes a function of its default export itself, by following the file's syntax
 * from the export to the function. A function that comes through anything else than an object, a
 * `const`, a function declaration, or a call of the SDK may be one of another file, even when this
 * file has a function with the same syntax. Later writes to a `const` object are not followed.
 * @param fnSource - Source of the loaded function, as an expression
 * @param sourceFilePath - File that has the default export
 * @param path - Properties that lead from the default export to the function
 * @returns Whether the file writes the function there
 */
export function isWrittenAt(
  fnSource: string,
  sourceFilePath: string,
  path: readonly string[],
): boolean {
  const file = readFileValues(parseScript(transpileFile(sourceFilePath)));
  const exported = file.values.get("default");
  const value = exported && findValue(exported, path, file);
  return value !== undefined && functionKey(value) === loadedFunctionKey(fnSource);
}

/** What a script takes from outside itself and the platform does not have. */
export interface UnavailableNames {
  /** Names of globals and of modules such as `node:crypto` */
  names: string[];
  /** What to use in place of each module among the names */
  replacements: string[];
}

/**
 * List what a bundled function takes from outside itself and does not get on the platform: variables
 * of its file that could not be included, modules, and globals the platform does not have, unless the
 * code reads them only behind a `typeof` check.
 * @param chunk - Chunk from {@link bundleScriptFunction}
 * @param unresolved - Names without a binding, from {@link resolveNeededBindings}
 * @param declared - Names the file declares, from {@link readTopLevelNames}
 * @returns The names, and replacements for modules
 */
export function findUnavailableNames(
  chunk: rolldown.OutputChunk,
  unresolved: readonly string[],
  declared: ReadonlySet<string>,
): UnavailableNames {
  const modules = [...chunk.imports, ...chunk.dynamicImports];
  const provided = new Set(["module", "exports", ...(modules.length > 0 ? ["require"] : [])]);
  const missing = findUndefinedReferences(chunk.code, { builtins: PLATFORM_SCRIPT_GLOBALS });
  const read = findUndefinedReferences(chunk.code, {
    includeGuardedReferences: true,
    builtins: new Set(),
  });
  const names = new Set([
    ...unresolved.filter((name) => declared.has(name) && read.has(name)),
    ...missing.difference(provided),
    ...modules,
  ]);
  return { names: [...names], replacements: modules.map(getNodeBuiltinMessage) };
}

interface ScriptFunctionBundle extends Pick<
  PlatformBundleDefaults,
  "dateDefault" | "decimalDefault"
> {
  /** Name that identifies the entry in build errors */
  entryName: string;
  /** Entry from {@link buildMinimalEntryFromResolved} */
  entryContent: string;
  /** File the function is defined in, which decides how its imports resolve */
  sourceFilePath: string;
  tsconfig: string | undefined;
  /** Plugins to run after the ones every bundle uses */
  plugins?: rolldown.Plugin[] | undefined;
}

/**
 * Bundle one function with what it uses from its file into a CommonJS script that sets
 * `module.exports.main`.
 * @param bundle - Entry and build settings
 * @returns The bundled chunk
 */
export async function bundleScriptFunction(
  bundle: ScriptFunctionBundle,
): Promise<rolldown.OutputChunk> {
  const { entryName, entryContent, sourceFilePath, tsconfig, dateDefault, decimalDefault } = bundle;
  const entry = createVirtualEntry(entryName, entryContent, "ts", sourceFilePath);
  const bundleLog = createBundleLog({ tsconfig });
  const buildResult = await rolldown.build({
    plugins: [
      entry.plugin,
      createTsconfigPathsPlugin({ virtualEntrySourceFile: sourceFilePath }),
      createPlatformBundleDefinePlugin(undefined, {
        dateDefault,
        decimalDefault,
        kyselyTemporal: false,
        kyselyDecimal: false,
      }),
      ...(bundle.plugins ?? []),
    ],
    input: entry.input,
    write: false,
    output: {
      format: "cjs",
      sourcemap: false,
      minify: true,
      codeSplitting: false,
    },
    tsconfig,
    treeshake: {
      moduleSideEffects: false,
      annotations: true,
      unknownGlobalSideEffects: false,
    },
    ...bundleLog.options,
  } as rolldown.BuildOptions);
  bundleLog.assertAllResolved();

  return buildResult.output[0];
}
