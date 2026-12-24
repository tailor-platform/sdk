import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { resolve } from "pathe";
import * as rolldown from "rolldown";
import { transformSync } from "rolldown/utils";
import { PLATFORM_SCRIPT_GLOBALS } from "#/utils/es-builtins";
import { getNodeBuiltinMessage } from "#/utils/node-builtins";
import { syntaxKey } from "#/utils/script-expr";
import { TS_TRANSFORM_OPTIONS } from "../ts-hook.mjs";
import { collectTopLevelNames, walkBindingAware } from "./binding-aware-walk";
import { createBundleLog } from "./bundle-log";
import { findUndefinedReferences, TS_TYPE_FIELDS } from "./free-variables";
import {
  createPlatformBundleDefinePlugin,
  type PlatformBundleDefaults,
} from "./platform-bundle-plugin";
import { createTsconfigPathsPlugin } from "./tsconfig-paths-plugin";
import { createVirtualEntry } from "./virtual-entry";

/** Binding found in the source file: either an import or a top-level declaration */
export type SourceBinding = {
  name: string;
  /** The original source text of the import/declaration statement */
  sourceText: string;
  kind: "import" | "declaration";
};

/**
 * Collect all Identifier names from a TypeScript/JavaScript code string using oxc-parser.
 * @param code - Code string to analyze.
 * @returns Set of identifier names found in the code.
 */
function collectIdentifierNames(code: string): Set<string> {
  const { program } = parseSync("_.ts", code);
  const names = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (record.type === "Identifier" && typeof record.name === "string") {
      names.add(record.name);
    }
    for (const [key, value] of Object.entries(record)) {
      // Skip non-computed MemberExpression property (e.g. `length` in `value.length`)
      // but keep computed properties (e.g. `foo` in `obj[foo]`) as they are real references
      if (key === "property" && record.type === "MemberExpression" && !record.computed) continue;
      // Skip non-computed Property keys (e.g. `format` in `{ format: "x" }` is not a reference)
      if (key === "key" && record.type === "Property" && !record.computed) continue;
      // Skip TypeScript type annotation fields (not runtime references)
      if (TS_TYPE_FIELDS.has(key)) continue;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
      } else if (value && typeof value === "object" && "type" in value) {
        walk(value);
      }
    }
  };
  walk(program);
  return names;
}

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

/**
 * Resolve all bindings needed by a function, recursively including
 * dependencies of top-level declarations.
 * @param freeVars - Set of free variable names extracted from the function.
 * @param sourceBindings - Available bindings from the source file.
 * @returns Object with needed import statements and declaration texts.
 */
export function resolveNeededBindings(
  freeVars: Set<string>,
  sourceBindings: Map<string, SourceBinding>,
): { imports: string[]; declarations: string[]; unresolved: string[] } {
  const neededImports = new Set<string>();
  const neededDeclarations = new Set<string>();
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

      if (binding.kind === "import") {
        neededImports.add(binding.sourceText);
      } else {
        // Parse the declaration with oxc-parser (handles TypeScript) and collect
        // all Identifier names, then resolve those that match other source bindings.
        const identifiers = collectIdentifierNames(binding.sourceText);
        const referencedVars = new Set<string>();
        for (const id of identifiers) {
          if (id !== varName && sourceBindings.has(id)) {
            referencedVars.add(id);
          }
        }
        resolveVars(referencedVars);
        neededDeclarations.add(binding.sourceText);
      }
    }
  };

  resolveVars(freeVars);

  return {
    imports: [...neededImports],
    declarations: [...neededDeclarations],
    unresolved,
  };
}

/**
 * Build entry file content from already-resolved imports and declarations.
 * @param imports - Import statement texts.
 * @param declarations - Declaration statement texts.
 * @param fnSource - The function source code.
 * @param sourceFilePath - Path to the source file for resolving relative imports.
 * @param multiArg - Whether the function accepts multiple arguments (spread via `...args`).
 * @returns Entry file content string.
 */
export function buildMinimalEntryFromResolved(
  imports: string[],
  declarations: string[],
  fnSource: string,
  sourceFilePath: string,
  multiArg = false,
): string {
  const sourceDir = resolve(sourceFilePath, "..").replace(/\\/g, "/");

  // Rewrite relative import paths to absolute paths so rolldown can resolve them
  const resolvedImports = imports.map((imp) =>
    imp.replace(
      /from\s+["'](\.[^"']+)["']/g,
      (_match, relPath: string) => `from "${resolve(sourceDir, relPath).replace(/\\/g, "/")}"`,
    ),
  );

  const lines = [
    ...resolvedImports,
    ...declarations,
    multiArg
      ? `export function main(...args) { return (${fnSource})(...args); }`
      : `export function main(input) { return (${fnSource})(input); }`,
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
  const parse = (code: string) => parseSync("_.js", code, { preserveParens: false }).program;
  const [statement] = parse(`(${fnSource});`).body;
  if (statement?.type !== "ExpressionStatement") return undefined;
  const wanted = functionKey(statement.expression);

  // The loaded function has its types removed and its enum members inlined.
  const source = readFileSync(sourceFilePath, "utf-8");
  const { code } = transformSync(sourceFilePath, source, TS_TRANSFORM_OPTIONS);
  const boundAround: ReadonlySet<string>[] = [];
  walkBindingAware(parse(code), names, (node, shadowedNames) => {
    if (
      (node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionExpression" ||
        node.type === "FunctionDeclaration") &&
      functionKey(node) === wanted
    ) {
      boundAround.push(shadowedNames);
    }
  });
  if (boundAround.length === 0) return undefined;

  const enclosing = new Set(boundAround.flatMap((bound) => [...bound]));
  const unbound = findUndefinedReferences(code, {
    includeGuardedReferences: true,
    builtins: new Set(),
  });
  const globals = [...names].filter((name) => unbound.has(name) && !enclosing.has(name));
  return { enclosing, globals: new Set(globals) };
}

/** What a script takes from outside itself and the platform does not have. */
export interface UnavailableNames {
  /** Names of globals and of modules such as `node:crypto` */
  names: string[];
  /** What to use in place of each module among the names */
  replacements: string[];
}

/**
 * List what a bundled function still takes from outside itself and the platform does not have. A
 * global that the code reads only behind a `typeof` check is left out, but not a variable of the
 * file, which the check would find missing.
 * @param chunk - Chunk from {@link bundleScriptFunction}
 * @param sourceFilePath - File that defines the function
 * @returns The names, and replacements for modules
 */
export function findUnavailableNames(
  chunk: rolldown.OutputChunk,
  sourceFilePath: string,
): UnavailableNames {
  const modules = [...chunk.imports, ...chunk.dynamicImports];
  const provided = new Set(["module", "exports", ...(modules.length > 0 ? ["require"] : [])]);
  const builtins = PLATFORM_SCRIPT_GLOBALS;
  const unguarded = findUndefinedReferences(chunk.code, { builtins });
  const { program } = parseSync(sourceFilePath, readFileSync(sourceFilePath, "utf-8"));
  const declared = collectTopLevelNames(program);
  const names = [
    ...findUndefinedReferences(chunk.code, { includeGuardedReferences: true, builtins }),
  ].filter((name) => (unguarded.has(name) || declared.has(name)) && !provided.has(name));
  return { names: [...names, ...modules], replacements: modules.map(getNodeBuiltinMessage) };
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
