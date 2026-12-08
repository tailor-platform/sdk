import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { resolve } from "pathe";
import * as rolldown from "rolldown";
import { createBundleLog } from "#/cli/bundler/bundle-log";
import { findUndefinedReferences, TS_TYPE_FIELDS } from "#/cli/bundler/free-variables";
import { createPlatformBundleDefinePlugin } from "#/cli/bundler/platform-bundle-plugin";
import { createTsconfigPathsPlugin } from "#/cli/bundler/tsconfig-paths-plugin";
import { createVirtualEntry } from "#/cli/bundler/virtual-entry";
import { CLIError } from "#/cli/errors/errors";
import { stringifyFunction } from "#/parser/service/tailordb/field";
import { buildHookCallArgs } from "#/parser/service/tailordb/hook-args-object";
import {
  getPrecompiledScriptExpr,
  setPrecompiledScriptExpr,
} from "#/parser/service/tailordb/hooks-validate-precompiled-expr";
import { assertDefined } from "#/utils/assert";
import { assertParsableExpression } from "#/utils/script-expr";
import type { ScriptExprKind } from "#/parser/service/tailordb/types";
import type { EffectiveDateDefault } from "#/runtime/types";
import type { TailorDBTypeRaw as TailorDBTypeSchemaOutput } from "#/types/tailordb.generated";

type ScriptFunction = (...args: unknown[]) => unknown;

type ScriptTarget = {
  fn: ScriptFunction;
  kind: ScriptExprKind;
};

/** Binding found in the source file: either an import or a top-level declaration */
export type SourceBinding = {
  name: string;
  /** The original source text of the import/declaration statement */
  sourceText: string;
  kind: "import" | "declaration";
};

function toScriptFunction(
  value: unknown,
  kind: ScriptExprKind,
  dateDefault: EffectiveDateDefault,
): ScriptFunction | undefined {
  if (typeof value !== "function") return undefined;
  // Already pinned (e.g. a built-in SDK hook, see `db.fields.timestamps()`) - bundling
  // it again would derive a new expr from this build's `Function.prototype.toString()`
  // output and overwrite the pin.
  if (getPrecompiledScriptExpr(value as ScriptFunction, kind, dateDefault)) return undefined;
  return value as unknown as ScriptFunction;
}

function collectScriptTargets(
  type: TailorDBTypeSchemaOutput,
  dateDefault: EffectiveDateDefault,
): ScriptTarget[] {
  const targets: ScriptTarget[] = [];

  const collectFieldTargets = (field: TailorDBTypeSchemaOutput["fields"][string]) => {
    const metadata = field.metadata;

    const createHook = toScriptFunction(metadata.hooks?.create, "hooks.create", dateDefault);
    if (createHook) {
      targets.push({ fn: createHook, kind: "hooks.create" });
    }
    const updateHook = toScriptFunction(metadata.hooks?.update, "hooks.update", dateDefault);
    if (updateHook) {
      targets.push({ fn: updateHook, kind: "hooks.update" });
    }

    for (const validateInput of metadata.validate ?? []) {
      const validateFn = toScriptFunction(validateInput, "validate", dateDefault);
      if (validateFn) targets.push({ fn: validateFn, kind: "validate" });
    }

    if (field.type === "nested" && field.fields) {
      for (const nestedField of Object.values(field.fields as TailorDBTypeSchemaOutput["fields"])) {
        collectFieldTargets(nestedField);
      }
    }
  };

  for (const field of Object.values(type.fields)) {
    collectFieldTargets(field);
  }

  if (type.metadata.typeHook) {
    for (const op of ["create", "update"] as const) {
      const kind = `typeHook.${op}` as const;
      const fn = toScriptFunction(type.metadata.typeHook[op], kind, dateDefault);
      if (fn) {
        targets.push({ fn, kind });
      }
    }
  }

  const typeValidateFn = toScriptFunction(type.metadata.typeValidate, "typeValidate", dateDefault);
  if (typeValidateFn) {
    targets.push({ fn: typeValidateFn, kind: "typeValidate" });
  }

  return targets;
}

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

function buildPrecompiledExpr(bundleCode: string, argsObject: string): string {
  return (
    "(() => {\n" +
    "  const module = { exports: {} };\n" +
    "  const exports = module.exports;\n" +
    `${bundleCode}\n` +
    `  return module.exports.main(${argsObject});\n` +
    "})()"
  );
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

type BundleScriptTargetArgs = {
  fn: ScriptFunction;
  kind: ScriptExprKind;
  sourceFilePath: string;
  sourceBindings: Map<string, SourceBinding>;
  tableName: string;
  targetIndex: number;
  tsconfig: string | undefined;
  dateDefault: EffectiveDateDefault;
};

async function bundleScriptTarget(args: BundleScriptTargetArgs): Promise<string> {
  const {
    fn,
    kind,
    sourceFilePath,
    sourceBindings,
    tableName,
    targetIndex,
    tsconfig,
    dateDefault,
  } = args;
  const context = `${kind} in table "${tableName}"`;
  const fnSource = stringifyFunction(fn);
  if ((kind === "typeValidate" || kind === "validate") && fn.constructor.name === "AsyncFunction") {
    throw CLIError({
      code: "TAILORDB_VALIDATOR_ASYNC_UNSUPPORTED",
      message: `${context} must be synchronous.`,
      details:
        "The generated validator runs synchronously, so issues reported after an await are silently lost.",
      suggestion: "Remove the async keyword.",
      context: { tableName, kind },
    });
  }
  const inlineExpr = assertParsableExpression(`(${fnSource})(${buildHookCallArgs(kind)})`, context);

  // Check if the function has free variables that need bundling
  const fnCode = `const __fn = ${fnSource};`;
  const freeVars = findUndefinedReferences(fnCode, { includeGuardedReferences: true });
  if (freeVars.size === 0) {
    // No external dependencies - use inline expression without bundling
    return inlineExpr;
  }

  const {
    imports,
    declarations,
    unresolved: unresolvedVars,
  } = resolveNeededBindings(freeVars, sourceBindings);
  const unguardedFreeVars = findUndefinedReferences(fnCode);
  const unresolved = unresolvedVars.filter((name) => unguardedFreeVars.has(name));
  if (imports.length === 0 && declarations.length === 0 && unresolved.length === 0) {
    return inlineExpr;
  }
  if (unresolved.length > 0) {
    throw CLIError({
      code: "TAILORDB_HOOK_UNRESOLVED_REFERENCE",
      message: `${context} captures unresolvable variables (${unresolved.join(", ")}).`,
      details: `${kind}: ${fnSource}`,
      suggestion:
        "Reference only variables that can be resolved from the source file in hooks and validators.",
      context: { tableName, kind, names: unresolved },
    });
  }

  const entryContent = buildMinimalEntryFromResolved(
    imports,
    declarations,
    fnSource,
    sourceFilePath,
    kind === "typeValidate",
  );
  const entry = createVirtualEntry(
    `tailordb-script:${tableName}:${targetIndex}`,
    entryContent,
    "ts",
    sourceFilePath,
  );

  const bundleLog = createBundleLog({ tsconfig });
  const buildResult = await rolldown.build({
    plugins: [
      entry.plugin,
      createTsconfigPathsPlugin({ virtualEntrySourceFile: sourceFilePath }),
      createPlatformBundleDefinePlugin(undefined, {
        dateDefault,
        decimalDefault: "legacy",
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

  const bundledCode = buildResult.output[0].code;
  return assertParsableExpression(
    buildPrecompiledExpr(bundledCode, buildHookCallArgs(kind)),
    context,
  );
}

/**
 * Precompile TailorDB hooks/validators into self-contained script expressions using rolldown.
 * Uses oxc-parser AST walking to extract free variables from functions, then builds
 * minimal entry points containing only the needed imports and declarations.
 * @param type - TailorDB table schema output.
 * @param sourceFilePath - Source file where the table is defined.
 * @param tsconfig - Resolved tsconfig path, or undefined if not found.
 * @param dateDefault - Representation applied to `t` date fields that omit `as`.
 */
export async function precompileTailorDBTypeScripts(
  type: TailorDBTypeSchemaOutput,
  sourceFilePath: string,
  tsconfig: string | undefined,
  dateDefault: EffectiveDateDefault = "legacy",
): Promise<void> {
  const targets = collectScriptTargets(type, dateDefault);
  if (targets.length === 0) return;

  // Collect source bindings once for all targets in this file
  const sourceBindings = collectSourceBindings(sourceFilePath);

  const results = await Promise.allSettled(
    targets.map((target, index) =>
      bundleScriptTarget({
        fn: target.fn,
        kind: target.kind,
        sourceFilePath,
        sourceBindings,
        tableName: type.name,
        targetIndex: index,
        tsconfig,
        dateDefault,
      }),
    ),
  );
  const firstError = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (firstError) {
    throw firstError.reason;
  }
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      const target = assertDefined(targets[index], `bundle target at index ${index} missing`);
      setPrecompiledScriptExpr(target.fn, target.kind, result.value, dateDefault);
    }
  }
}
