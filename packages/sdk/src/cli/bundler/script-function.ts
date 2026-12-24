import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { resolve } from "pathe";
import * as rolldown from "rolldown";
import { createBundleLog } from "./bundle-log";
import { TS_TYPE_FIELDS } from "./free-variables";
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
