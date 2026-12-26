import * as path from "pathe";
import { findUndefinedReferences } from "#/cli/bundler/free-variables";
import {
  buildMinimalEntryFromResolved,
  bundleScriptFunction,
  collectSourceBindings,
  findOutsideNameOrigins,
  findUnavailableNames,
  readTopLevelNames,
  resolveNeededBindings,
  type SourceBinding,
  type TopLevelNames,
  type UnavailableNames,
} from "#/cli/bundler/script-function";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { stringifyFunction } from "#/parser/service/tailordb/field";
import { buildHookCallArgs } from "#/parser/service/tailordb/hook-args-object";
import {
  getPrecompiledScriptExpr,
  setPrecompiledScriptExpr,
} from "#/parser/service/tailordb/hooks-validate-precompiled-expr";
import { assertDefined } from "#/utils/assert";
import { ES_BUILTINS, PLATFORM_SCRIPT_GLOBALS } from "#/utils/es-builtins";
import { assertParsableExpression } from "#/utils/script-expr";
import type { ScriptExprKind } from "#/parser/service/tailordb/types";
import type { EffectiveDateDefault } from "#/runtime/types";
import type { TailorDBTypeRaw as TailorDBTypeSchemaOutput } from "#/types/tailordb.generated";

type ScriptFunction = (...args: unknown[]) => unknown;

type ScriptTarget = {
  fn: ScriptFunction;
  kind: ScriptExprKind;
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

type BundleScriptTargetArgs = {
  fn: ScriptFunction;
  kind: ScriptExprKind;
  sourceFilePath: string;
  sourceBindings: Map<string, SourceBinding>;
  topLevelNames: TopLevelNames;
  tableName: string;
  targetIndex: number;
  tsconfig: string | undefined;
  dateDefault: EffectiveDateDefault;
};

interface BundledScript {
  expr: string;
  unavailable: UnavailableNames;
}

async function bundleScriptTarget(args: BundleScriptTargetArgs): Promise<BundledScript> {
  const {
    fn,
    kind,
    sourceFilePath,
    sourceBindings,
    topLevelNames: { declared, hiding },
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
  const isOfFile =
    !ES_BUILTINS.isDisjointFrom(hiding) &&
    findOutsideNameOrigins(fnSource, sourceFilePath, new Set()) !== undefined;
  const builtins = isOfFile ? ES_BUILTINS.difference(hiding) : ES_BUILTINS;
  const freeVars = findUndefinedReferences(fnCode, { includeGuardedReferences: true, builtins });
  const inline = (): BundledScript => ({
    expr: inlineExpr,
    unavailable: {
      names: [...findUndefinedReferences(fnCode, { builtins: PLATFORM_SCRIPT_GLOBALS })],
      replacements: [],
    },
  });
  if (freeVars.size === 0) {
    // No external dependencies - use inline expression without bundling
    return inline();
  }

  const {
    imports,
    declarations,
    unresolved: unresolvedVars,
  } = resolveNeededBindings(freeVars, sourceBindings);
  const unguardedFreeVars = findUndefinedReferences(fnCode, { builtins });
  const unresolved = unresolvedVars.filter((name) => unguardedFreeVars.has(name));
  if (imports.length === 0 && declarations.length === 0 && unresolved.length === 0) {
    return inline();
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

  const chunk = await bundleScriptFunction({
    entryName: `tailordb-script:${tableName}:${targetIndex}`,
    entryContent: buildMinimalEntryFromResolved(
      imports,
      declarations,
      fnSource,
      kind === "typeValidate",
    ),
    sourceFilePath,
    tsconfig,
    dateDefault,
    decimalDefault: "legacy",
  });
  const expr = buildPrecompiledExpr(chunk.code, buildHookCallArgs(kind));
  return {
    expr: assertParsableExpression(expr, context),
    unavailable: findUnavailableNames(chunk, unresolvedVars, declared),
  };
}

function warnUnavailableNames(
  table: string,
  file: string,
  script: ScriptExprKind,
  unavailable: UnavailableNames,
): void {
  const { names, replacements } = unavailable;
  reportWarning(
    {
      type: "tailordbScriptNamesUnavailable",
      message: `${script} in table "${table}" (${path.relative(process.cwd(), file)}) uses names it does not have on the platform: ${names.join(", ")}. If reading one of these names throws, creating or updating a record fails.`,
      suggestion: [
        ...replacements,
        "Use only imports, the file's top-level `const`, `let`, `var`, and `function` declarations, and globals that the platform has, or check for a global with `typeof` first.",
      ].join("\n"),
      context: { table, file, script, names },
    },
    { onceKey: `tailordbScriptNamesUnavailable:${file}:${table}:${script}:${names.join(",")}` },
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
  const topLevelNames = readTopLevelNames(sourceFilePath);

  const results = await Promise.allSettled(
    targets.map((target, index) =>
      bundleScriptTarget({
        fn: target.fn,
        kind: target.kind,
        sourceFilePath,
        sourceBindings,
        topLevelNames,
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
      const { expr, unavailable } = result.value;
      setPrecompiledScriptExpr(target.fn, target.kind, expr, dateDefault);
      if (unavailable.names.length > 0) {
        warnUnavailableNames(type.name, sourceFilePath, target.kind, unavailable);
      }
    }
  }
}
