import * as path from "pathe";
import { findUndefinedReferences } from "#/cli/bundler/free-variables";
import {
  buildMinimalEntryFromResolved,
  bundleScriptFunction,
  collectSourceBindings,
  findEnclosingNames,
  findUnavailableNames,
  readTopLevelNames,
  resolveNeededBindings,
  type LoadedFunction,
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

interface LoadedScript extends LoadedFunction {
  /** Script for a function that takes nothing from its file */
  inlineExpr: string;
}

function loadScript(fn: ScriptFunction, kind: ScriptExprKind, tableName: string): LoadedScript {
  const context = `${kind} in table "${tableName}"`;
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
  const source = stringifyFunction(fn);
  const inlineExpr = assertParsableExpression(`(${source})(${buildHookCallArgs(kind)})`, context);
  const outsideNames = findUndefinedReferences(`const __fn = ${source};`, {
    includeGuardedReferences: true,
    builtins: new Set(),
  });
  return { source, outsideNames, inlineExpr };
}

function suggestResolvableNames(
  kind: ScriptExprKind,
  enclosingNames: readonly string[],
  unresolved: readonly string[],
): string {
  const general =
    "Reference only variables that can be resolved from the source file in hooks and validators.";
  if (enclosingNames.length === 0) return general;
  const [call, replaced] =
    kind === "typeValidate"
      ? ["(args, issues) => check(10)(args, issues)", "check(10)"]
      : ["(args) => atMost(10)(args)", "atMost(10)"];
  return [
    `A function around this code sets ${enclosingNames.join(", ")}, and the script cannot include the value.`,
    `If that function creates only the hook or validator, call it inside one: \`${call}\` in place of \`${replaced}\`.`,
    "If it creates the field or the table, pass it the whole hook or validator in place of the value.",
    "If neither is the case, another function of the file creates one with the same code: rename the variable there.",
    ...(unresolved.length > enclosingNames.length ? [general] : []),
  ].join(" ");
}

type BundleScriptTargetArgs = {
  kind: ScriptExprKind;
  loaded: LoadedScript;
  /** Outside names that a scope around the function binds, or undefined when its file does not define it */
  enclosing: ReadonlySet<string> | undefined;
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
    kind,
    loaded: { source: fnSource, outsideNames, inlineExpr },
    enclosing,
    sourceFilePath,
    sourceBindings,
    topLevelNames: { declared, hiding },
    tableName,
    targetIndex,
    tsconfig,
    dateDefault,
  } = args;
  const context = `${kind} in table "${tableName}"`;
  const fnCode = `const __fn = ${fnSource};`;
  const builtins = enclosing ? ES_BUILTINS.difference(hiding) : ES_BUILTINS;
  const freeVars = outsideNames.difference(builtins);
  const enclosingNames = [...(enclosing ?? [])];
  const {
    imports,
    declarations,
    unresolved: unresolvedVars,
  } = resolveNeededBindings(freeVars, sourceBindings);
  const unguardedFreeVars = findUndefinedReferences(fnCode, { builtins });
  const unresolved = [
    ...new Set([
      ...enclosingNames,
      ...unresolvedVars.filter((name) => unguardedFreeVars.has(name)),
    ]),
  ];
  if (imports.length === 0 && declarations.length === 0 && unresolved.length === 0) {
    return {
      expr: inlineExpr,
      unavailable: {
        names: [...findUndefinedReferences(fnCode, { builtins: PLATFORM_SCRIPT_GLOBALS })],
        replacements: [],
      },
    };
  }
  if (unresolved.length > 0) {
    throw CLIError({
      code: "TAILORDB_HOOK_UNRESOLVED_REFERENCE",
      message: `${context} captures unresolvable variables (${unresolved.join(", ")}).`,
      details: `${kind}: ${fnSource}`,
      suggestion: suggestResolvableNames(kind, enclosingNames, unresolved),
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
  const loaded = targets.map(({ fn, kind }) => loadScript(fn, kind, type.name));
  const enclosing = findEnclosingNames(loaded, sourceFilePath);

  const results = await Promise.allSettled(
    targets.map((target, index) =>
      bundleScriptTarget({
        kind: target.kind,
        loaded: assertDefined(loaded[index], `loaded function at index ${index} missing`),
        enclosing: enclosing[index],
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
