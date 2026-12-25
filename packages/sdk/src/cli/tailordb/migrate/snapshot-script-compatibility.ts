import { findUndefinedReferences } from "#/cli/bundler/free-variables";
import { buildTypeScripts, type TypeScripts } from "#/parser/service/tailordb/type-script";
import { assertParsableExpression, sameScriptExpression } from "#/utils/script-expr";
import { withLocalOrder } from "./snapshot-order";
import type {
  SnapshotFieldConfig,
  SnapshotValidation,
  TailorDBSnapshotType,
} from "./snapshot-types";

function usesLegacyData(expr: string): boolean {
  return (
    expr.includes("_data") &&
    findUndefinedReferences(`(${expr}\n);`, { includeGuardedReferences: true }).has("_data")
  );
}

function normalizeValidations(
  validations: SnapshotValidation[],
  dataAccess: string,
): SnapshotValidation[] {
  const normalized: SnapshotValidation[] = [];
  let firstLegacy: SnapshotValidation | undefined;
  let checks: string[] = [];

  function flushLegacy(): void {
    if (!firstLegacy?.script) return;
    normalized.push({
      ...firstLegacy,
      script: {
        ...firstLegacy.script,
        expr: assertParsableExpression(
          `((_data) => { ${checks.join("\n")} })(${dataAccess})`,
          "legacy migration validator",
        ),
      },
    });
    firstLegacy = undefined;
    checks = [];
  }

  // Keep each legacy chain together to preserve short-circuiting on its first falsy result.
  for (const validation of validations) {
    if (validation.script && usesLegacyData(validation.script.expr)) {
      firstLegacy ??= validation;
      checks.push(
        `if (!(${validation.script.expr}\n)) return ${JSON.stringify(validation.errorMessage)};`,
      );
    } else {
      flushLegacy();
      normalized.push(validation);
    }
  }
  flushLegacy();
  return normalized;
}

function normalizeField(
  field: SnapshotFieldConfig,
  inputAccess: string,
  updateAccess: string,
  validateAccess: string,
  fieldName: string,
): SnapshotFieldConfig {
  const normalized = { ...field };
  if (field.fields) {
    // The script compiler binds __el while evaluating hooks and validators in array elements.
    const nestedInput = field.array ? "__el" : `${inputAccess}?.[${JSON.stringify(fieldName)}]`;
    const nestedUpdate = field.array ? "__el" : `${updateAccess}?.[${JSON.stringify(fieldName)}]`;
    const nestedValidate = field.array
      ? "__el"
      : `${validateAccess}?.[${JSON.stringify(fieldName)}]`;
    normalized.fields = Object.fromEntries(
      Object.entries(field.fields).map(([name, nested]) => [
        name,
        normalizeField(nested, nestedInput, nestedUpdate, nestedValidate, name),
      ]),
    );
  }
  if (field.hooks) {
    normalized.hooks = { ...field.hooks };
    for (const operation of ["create", "update"] as const) {
      const hook = field.hooks[operation];
      if (hook && usesLegacyData(hook.expr)) {
        const dataExpr = operation === "update" ? updateAccess : inputAccess;
        normalized.hooks[operation] = {
          ...hook,
          expr: assertParsableExpression(
            `((_data) => (${hook.expr}\n))(${dataExpr})`,
            "legacy migration hook",
          ),
        };
      }
    }
  }
  if (field.validate) {
    normalized.validate = normalizeValidations(field.validate, validateAccess);
  }
  return normalized;
}

/**
 * Adapt historical scripts for execution while leaving persisted metadata unchanged.
 * @param table - Table whose field scripts will be compiled
 * @returns Table with legacy field scripts adapted in memory
 */
function normalizeTableScriptCompatibility(table: TailorDBSnapshotType): TailorDBSnapshotType {
  return {
    ...table,
    fields: Object.fromEntries(
      Object.entries(table.fields).map(([name, field]) => [
        name,
        normalizeField(
          field,
          "_input",
          "Object.assign({}, _oldRecord, _input)",
          "_newRecord",
          name,
        ),
      ]),
    ),
  };
}

/**
 * Build the table-level scripts a deploy writes for a snapshot table.
 * @param table - Snapshot table whose field and table scripts are compiled
 * @returns The hook and validate scripts, each ending in its source hash
 */
export function buildSnapshotTableScripts(table: TailorDBSnapshotType): TypeScripts {
  return buildTypeScripts(normalizeTableScriptCompatibility(table).fields, {
    sourceFields: table.fields,
    typeHookExpr: table.typeHookExpr,
    typeValidateExpr: table.typeValidateExpr,
  });
}

/**
 * Whether two sets of table scripts differ only in how a loader printed them.
 * @param left - Scripts of one side
 * @param right - Scripts of the other side
 * @returns True when every hook and validate script parses to the same syntax tree
 */
export function sameTableScripts(left: TypeScripts, right: TypeScripts): boolean {
  return (
    sameScriptExpression(left.typeHook?.create?.expr, right.typeHook?.create?.expr) &&
    sameScriptExpression(left.typeHook?.update?.expr, right.typeHook?.update?.expr) &&
    sameScriptExpression(left.typeValidate?.create?.expr, right.typeValidate?.create?.expr) &&
    sameScriptExpression(left.typeValidate?.update?.expr, right.typeValidate?.update?.expr)
  );
}

function adoptFieldScripts(
  local: Record<string, SnapshotFieldConfig>,
  recorded: Record<string, SnapshotFieldConfig>,
): Record<string, SnapshotFieldConfig> {
  return Object.fromEntries(
    Object.entries(local).map(([name, field]) => {
      const recordedField = recorded[name];
      if (!recordedField) return [name, field];
      return [
        name,
        {
          ...field,
          hooks: recordedField.hooks,
          validate: recordedField.validate,
          ...(field.fields &&
            recordedField.fields && {
              fields: adoptFieldScripts(field.fields, recordedField.fields),
            }),
        },
      ];
    }),
  );
}

/**
 * Take the scripts of a recorded table when the local table's scripts only print differently.
 * Everything downstream, such as comparing, writing and restoring the table, then keeps the
 * spelling whose hash the workspace already holds.
 * @param local - Table from the local definitions
 * @param recorded - The same table as the migration history recorded it
 * @returns The local table carrying the recorded scripts, or the local table when its scripts differ in syntax
 */
export function adoptRecordedScripts(
  local: TailorDBSnapshotType,
  recorded: TailorDBSnapshotType,
): TailorDBSnapshotType {
  const recordedScripts = buildSnapshotTableScripts(withLocalOrder(recorded, local));
  if (!sameTableScripts(buildSnapshotTableScripts(local), recordedScripts)) {
    return local;
  }
  return {
    ...local,
    fields: adoptFieldScripts(local.fields, recorded.fields),
    typeHookExpr: recorded.typeHookExpr,
    typeValidateExpr: recorded.typeValidateExpr,
  };
}
