/**
 * DB types generator for TailorDB migrations
 *
 * Generates db.ts file containing Kysely Transaction types
 * for the schema a migration script runs against.
 */

import * as fs from "node:fs/promises";
import { buildPreMigrationSnapshot } from "#/cli/tailordb/migrate/pre-migration-schema";
import {
  applyDiffToSnapshot,
  getMigrationFilePath,
  isBreakingIndexChange,
  type SchemaSnapshot,
  type SnapshotFieldConfig,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import { assertDefined } from "#/utils/assert";
import {
  COLUMN_TYPE_ALIASES,
  type ColumnTypeOptions,
  type SpelledColumnType,
  isFilledOnCreate,
  mapFieldTypeToColumnType,
} from "#/utils/field-column-type";
import type { MigrationDiff } from "#/cli/tailordb/migrate/diff-calculator";
import type { ExpandContractPlan } from "#/cli/tailordb/migrate/expand-contract";

/**
 * Information about enum value changes
 */
interface EnumValueChange {
  /** Allowed values before the change */
  beforeValues: string[];
  /** Allowed values after the change */
  afterValues: string[];
  /** Whether the field is required after the change */
  afterRequired: boolean;
}

/**
 * Information about breaking change fields that need special handling
 */
interface BreakingChangeFieldInfo {
  /** Map of tableName -> Set of fieldNames the script must fill before they become required */
  optionalToRequired: Map<string, Set<string>>;
  /** Map of tableName -> Map of fieldName -> EnumValueChange for enum value changes */
  enumValueChanges: Map<string, Map<string, EnumValueChange>>;
  /** Map of tableName -> Set of fieldNames a conversion script clears */
  clearedFields: Map<string, Set<string>>;
  /** Map of tableName -> Set of fieldNames a unique constraint or unique index the migration adds covers */
  madeUnique: Map<string, Set<string>>;
}

/**
 * Extract breaking change field information from diff
 * @param {SchemaSnapshot} preMigration - Schema the migration script runs against
 * @param {SchemaSnapshot} target - Schema after the migration
 * @param {MigrationDiff} diff - Migration diff
 * @returns {BreakingChangeFieldInfo} Breaking change field information
 */
function extractBreakingChangeFields(
  preMigration: SchemaSnapshot,
  target: SchemaSnapshot,
  diff: MigrationDiff,
): BreakingChangeFieldInfo {
  const optionalToRequired = new Map<string, Set<string>>();
  const enumValueChanges = new Map<string, Map<string, EnumValueChange>>();
  const madeUnique = new Map<string, Set<string>>();

  for (const table of Object.values(target.tables)) {
    const preMigrationTable = preMigration.tables[table.name];
    const relaxed = Object.entries(table.fields).filter(([fieldName, field]) => {
      const preMigrationField = preMigrationTable?.fields[fieldName];
      return field.required && preMigrationField !== undefined && !preMigrationField.required;
    });
    if (relaxed.length > 0) {
      optionalToRequired.set(table.name, new Set(relaxed.map(([fieldName]) => fieldName)));
    }

    const unique = new Set(
      Object.entries(table.fields)
        .filter(([fieldName, field]) => {
          const preMigrationField = preMigrationTable?.fields[fieldName];
          return (
            (field.unique ?? false) &&
            preMigrationField !== undefined &&
            !(preMigrationField.unique ?? false)
          );
        })
        .map(([fieldName]) => fieldName),
    );
    for (const [indexName, index] of Object.entries(table.indexes ?? {})) {
      const preMigrationIndex = preMigrationTable?.indexes?.[indexName];
      if (isBreakingIndexChange(table.name, indexName, preMigrationIndex, index)) {
        for (const fieldName of index.fields) unique.add(fieldName);
      }
    }
    if (unique.size > 0) madeUnique.set(table.name, unique);
  }

  for (const change of diff.changes) {
    if (change.kind === "field_modified" || change.kind === "field_type_modified") {
      const { before, after } = change;

      // Check if this is an enum value change. Snapshots omit allowedValues
      // when an enum has no values left, so a missing list is an empty one.
      if (before.type === "enum" && after.type === "enum") {
        // Check if there are any differences in allowed values
        const beforeValues = (before.allowedValues ?? []).map((v) => v.value);
        const afterValues = (after.allowedValues ?? []).map((v) => v.value);
        const beforeSet = new Set(beforeValues);
        const afterSet = new Set(afterValues);
        const hasChanges =
          beforeValues.some((v) => !afterSet.has(v)) || afterValues.some((v) => !beforeSet.has(v));

        if (hasChanges) {
          if (!enumValueChanges.has(change.tableName)) {
            enumValueChanges.set(change.tableName, new Map());
          }
          assertDefined(
            enumValueChanges.get(change.tableName),
            "enumValueChanges entry missing",
          ).set(change.fieldName, {
            beforeValues,
            afterValues,
            afterRequired: after.required,
          });
        }
      }
    }
  }

  return {
    optionalToRequired,
    enumValueChanges,
    clearedFields: new Map<string, Set<string>>(),
    madeUnique,
  };
}

/**
 * Generate the complete db.ts file content for the schema a migration script runs against
 * @param {SchemaSnapshot} previousSnapshot - Schema before the migration
 * @param {MigrationDiff} [diff] - The migration's diff; without one, the types follow
 * `previousSnapshot`
 * @param expandPlans - Field changes carried through temporary fields
 * @param options - The column type options, such as `temporal` for Temporal column types
 * instead of the `Date`/`string` defaults
 * @returns {string} Generated db.ts file contents
 */
function generateDbTypesFromSnapshot(
  previousSnapshot: SchemaSnapshot,
  diff?: MigrationDiff,
  expandPlans: readonly ExpandContractPlan[] = [],
  options: ColumnTypeOptions = {},
): string {
  const preMigration = diff ? buildPreMigrationSnapshot(previousSnapshot, diff) : previousSnapshot;
  const breakingChangeFields = diff
    ? extractBreakingChangeFields(preMigration, applyDiffToSnapshot(previousSnapshot, diff), diff)
    : {
        optionalToRequired: new Map(),
        enumValueChanges: new Map(),
        clearedFields: new Map<string, Set<string>>(),
        madeUnique: new Map<string, Set<string>>(),
      };

  for (const plan of expandPlans) {
    const cleared = breakingChangeFields.clearedFields.get(plan.tableName) ?? new Set<string>();
    cleared.add(plan.fieldName);
    breakingChangeFields.clearedFields.set(plan.tableName, cleared);
  }

  const tables = Object.values(preMigration.tables);
  if (tables.length === 0) {
    return generateEmptyDbTypes(previousSnapshot.namespace);
  }

  // Track which utility types are used
  const usedUtilityTypes = new Set<UsedUtilityType>();
  let usedColumnType = false;
  let usedArrayColumnType = false;
  const spelledTypes = new Set<SpelledColumnType>();

  // Generate type definitions
  const typeDefinitions: string[] = [];
  for (const type of tables) {
    const result = generateTableType(type, breakingChangeFields, options);
    for (const usedType of result.usedUtilityTypes) usedUtilityTypes.add(usedType);
    usedColumnType = usedColumnType || result.usedColumnType;
    usedArrayColumnType = usedArrayColumnType || result.usedArrayColumnType;
    for (const spelledType of result.spelledTypes) spelledTypes.add(spelledType);
    typeDefinitions.push(result.typeDef);
  }

  // Build imports. Timestamp/Generated/Serial/Temporal* come from
  // @tailor-platform/sdk/kysely (not redeclared here) so this file always reflects
  // whatever those utility types currently mean, the same as ColumnType/Transaction do.
  const imports: string[] = ["type Transaction as KyselyTransaction", "type Generated"];
  if (usedColumnType) {
    imports.unshift("type ColumnType");
  }
  if (usedArrayColumnType) {
    imports.push("type ArrayColumnType");
  }
  if (usedUtilityTypes.has("Timestamp")) {
    imports.push("type Timestamp");
  }
  if (usedUtilityTypes.has("Serial")) {
    imports.push("type Serial");
  }
  if (usedUtilityTypes.has("TemporalDate")) {
    imports.push("type TemporalDate");
  }
  if (usedUtilityTypes.has("TemporalInstant")) {
    imports.push("type TemporalInstant");
  }
  if (usedUtilityTypes.has("TemporalTime")) {
    imports.push("type TemporalTime");
  }
  if (usedUtilityTypes.has("DecimalValue")) {
    imports.push("type DecimalValue");
  }
  for (const spelledType of spelledTypes) imports.push(`type ${spelledType}`);

  // Build output
  const lines: string[] = [
    "/**",
    " * Auto-generated Kysely types for migration script.",
    " * These types reflect the database schema state at this migration point.",
    " *",
    " * DO NOT EDIT - This file is auto-generated by the migration system.",
    " */",
    "",
    `import { ${imports.join(", ")} } from "@tailor-platform/sdk/kysely";`,
    'import type { Env } from "@tailor-platform/sdk";',
    "",
    "export interface Database {",
    ...typeDefinitions,
    "}",
    "",
    "export type Transaction = KyselyTransaction<Database>;",
    "",
    ...MIGRATION_SCRIPT_TYPE_LINES,
  ];

  return lines.join("\n") + "\n";
}

/** Script-facing types and helpers every generated db.ts declares after `Transaction`. */
const MIGRATION_SCRIPT_TYPE_LINES = [
  "/** Context passed as the second argument to the migration's `main` function and to each step. */",
  "export type MigrationContext = {",
  "  env: keyof Env extends never ? Record<string, string | number | boolean> : Env;",
  "};",
  "",
  "/** One step of a multi-step migration. Each step runs in its own transaction. */",
  "export type MigrationStep = {",
  "  /** Steps that must complete before this one starts. */",
  "  dependsOn?: readonly string[];",
  "  run: (trx: Transaction, context: MigrationContext) => Promise<unknown>;",
  "};",
  "",
  "/** Steps a migration exports as `steps` instead of `main`, keyed by step name. */",
  "export type MigrationSteps = Record<string, MigrationStep>;",
  "",
  "/**",
  " * Marks a value or a step the migration script still needs. The generated script calls it",
  " * where a decision is yours to make, so the migration fails, and `tailor tailordb migration",
  " * validate` and `tailor deploy` reject it, until you replace every call.",
  " */",
  "export function TODO(message: string): never {",
  "  throw new Error(`TODO: ${message}`);",
  "}",
];

/**
 * Generate an empty db.ts file for migrations with no tables
 * @param {string} namespace - Namespace name
 * @returns {string} Empty db.ts file contents
 */
function generateEmptyDbTypes(namespace: string): string {
  return (
    [
      "/**",
      " * Auto-generated Kysely types for migration script.",
      ` * Namespace: ${namespace}`,
      " *",
      " * DO NOT EDIT - This file is auto-generated by the migration system.",
      " */",
      "",
      'import { type Transaction as KyselyTransaction } from "@tailor-platform/sdk/kysely";',
      'import type { Env } from "@tailor-platform/sdk";',
      "",
      "// eslint-disable-next-line @typescript-eslint/no-empty-object-type",
      "export interface Database {}",
      "",
      "export type Transaction = KyselyTransaction<Database>;",
      "",
      ...MIGRATION_SCRIPT_TYPE_LINES,
    ].join("\n") + "\n"
  );
}

/**
 * Generate table type definition from a snapshot type
 * @param {TailorDBSnapshotType} type - Table snapshot
 * @param {BreakingChangeFieldInfo} breakingChangeFields - Breaking change field info
 * @param options - The column type options, such as `temporal` for Temporal column types
 * instead of the `Date`/`string` defaults
 * @returns {{ typeDef: string; usedUtilityTypes: ReadonlySet<UsedUtilityType>; usedColumnType: boolean; usedArrayColumnType: boolean; spelledTypes: ReadonlySet<SpelledColumnType> }} Generated type and utility type usage
 */
function generateTableType(
  type: TailorDBSnapshotType,
  breakingChangeFields: BreakingChangeFieldInfo,
  options: ColumnTypeOptions = {},
): {
  typeDef: string;
  usedUtilityTypes: ReadonlySet<UsedUtilityType>;
  usedColumnType: boolean;
  usedArrayColumnType: boolean;
  spelledTypes: ReadonlySet<SpelledColumnType>;
} {
  const fieldLines: string[] = [];
  const usedUtilityTypes = new Set<UsedUtilityType>();
  let usedColumnType = false;
  let usedArrayColumnType = false;
  const spelledTypes = new Set<SpelledColumnType>();

  // Add id field first
  fieldLines.push("    id: Generated<string>;");

  // Get fields that are changing from optional to required for this table
  const optionalToRequiredFields =
    breakingChangeFields.optionalToRequired.get(type.name) || new Set();

  // Get enum value changes for this type
  const enumValueChangesForType = breakingChangeFields.enumValueChanges.get(type.name) || new Map();

  // Fields a conversion script clears once it has carried the value across
  const clearedFieldsForType =
    breakingChangeFields.clearedFields.get(type.name) ?? new Set<string>();

  const madeUniqueFieldsForType =
    breakingChangeFields.madeUnique.get(type.name) ?? new Set<string>();

  for (const [fieldName, fieldConfig] of Object.entries(type.fields)) {
    if (fieldName === "id") continue;

    const isOptionalToRequired = optionalToRequiredFields.has(fieldName);
    const enumValueChange = enumValueChangesForType.get(fieldName);
    const result = generateFieldType(fieldConfig, isOptionalToRequired, enumValueChange, options);
    // A conversion script clears its source field, and Kysely reads the third
    // ColumnType slot for updates.
    const clearable = clearedFieldsForType.has(fieldName);
    const clearableResult = clearable
      ? generateClearableFieldType(fieldConfig, options)
      : undefined;
    const rewritesExisting = isOptionalToRequired || madeUniqueFieldsForType.has(fieldName);
    const column = wrapPlatformFilledColumn(
      (clearableResult ?? result).type,
      fieldConfig,
      rewritesExisting,
    );
    fieldLines.push(`    ${fieldName}: ${column.type};`);
    if (column.usesSerial) usedUtilityTypes.add("Serial");
    if (!clearable && result.usedUtilityType) usedUtilityTypes.add(result.usedUtilityType);
    usedColumnType = usedColumnType || result.usedColumnType || clearable;
    usedArrayColumnType = usedArrayColumnType || (!clearable && result.usedArrayColumnType);
    for (const spelledType of clearable
      ? (clearableResult?.spelledTypes ?? NO_SPELLED_TYPES)
      : result.spelledTypes) {
      spelledTypes.add(spelledType);
    }
  }

  const typeDef = `  ${type.name}: {\n${fieldLines.join("\n")}\n  }`;

  return { typeDef, usedUtilityTypes, usedColumnType, usedArrayColumnType, spelledTypes };
}

/**
 * Wrap a column the platform fills, as the app's Kysely types do: a serial field
 * in `Serial<>`, and a field filled on create in `Generated<>`.
 * @param type - Column type before wrapping
 * @param config - Field configuration in the pre-migration snapshot
 * @param rewritesExisting - Whether the script writes the field's existing values, which
 * keeps a serial field writable and only lets inserts omit it
 * @returns The wrapped column type, and whether it uses `Serial`
 */
function wrapPlatformFilledColumn(
  type: string,
  config: SnapshotFieldConfig,
  rewritesExisting: boolean,
): { type: string; usesSerial: boolean } {
  const isSerial = config.serial !== undefined;
  const usesSerial = isSerial && !rewritesExisting;
  const wrapped = usesSerial ? `Serial<${type}>` : type;
  const omittable = isFilledOnCreate(config) || (isSerial && rewritesExisting);
  return { type: omittable ? `Generated<${wrapped}>` : wrapped, usesSerial };
}

/** A utility type reported as used, so the generated file's imports cover it. */
type UsedUtilityType =
  | "Timestamp"
  | "Serial"
  | "TemporalDate"
  | "TemporalInstant"
  | "TemporalTime"
  | "DecimalValue";

const NO_SPELLED_TYPES: ReadonlySet<SpelledColumnType> = new Set();

function mapToTsType(
  fieldType: string,
  allowedValues?: SnapshotFieldConfig["allowedValues"],
  options: ColumnTypeOptions = {},
): {
  type: string;
  usedUtilityType?: UsedUtilityType | undefined;
} {
  if (fieldType === "nested") {
    return { type: "Record<string, unknown>" };
  }
  if (fieldType === "enum" && allowedValues && allowedValues.length > 0) {
    return { type: `(${formatEnumUnion(allowedValues.map((v) => v.value))})` };
  }
  if (fieldType === "enum") {
    return { type: "string" };
  }
  const type = mapFieldTypeToColumnType(fieldType, options);
  const usedUtilityType = COLUMN_TYPE_ALIASES.has(type) ? (type as UsedUtilityType) : undefined;
  return { type, usedUtilityType };
}

function formatEnumUnion(values: string[]): string {
  return values.map((v) => `"${v}"`).join(" | ");
}

function formatEnumSlot(values: string[], array: boolean, nullable: boolean): string {
  if (values.length === 0) {
    if (!array) return nullable ? "null" : "never";
    return nullable ? "never[] | null" : "never[]";
  }
  const union = formatEnumUnion(values);
  if (array) return nullable ? `(${union})[] | null` : `(${union})[]`;
  return nullable ? `(${union}) | null` : union;
}

/**
 * Column type for an enum field whose allowed values change.
 *
 * Rows still hold the old values (and null, if either side is optional) until
 * the migration script rewrites them, so the select slot is the union of both
 * states; the write slots only accept what the post-migration schema does.
 * @param enumValueChange - Allowed values before and after, and post-migration required-ness
 * @param config - Field configuration in the pre-migration snapshot
 * @returns {string} Generated column type
 */
function generateEnumChangeColumnType(
  enumValueChange: EnumValueChange,
  config: SnapshotFieldConfig,
): string {
  const array = config.array ?? false;
  const allValues = [...new Set([...enumValueChange.beforeValues, ...enumValueChange.afterValues])];
  const writeNullable = !enumValueChange.afterRequired;
  const selectType = formatEnumSlot(allValues, array, !config.required || writeNullable);
  const writeType = formatEnumSlot(enumValueChange.afterValues, array, writeNullable);
  return `ColumnType<${selectType}, ${writeType}, ${writeType}>`;
}

/**
 * Column type for a field the migration script both reads and clears.
 *
 * Kysely takes the select, insert, and update types from the three slots in
 * turn, so the update slot has to accept the null the script writes.
 * @param config - Field configuration in the pre-migration snapshot
 * @param options - The column type options, such as `temporal` for Temporal column types
 * instead of the `Date`/`string` defaults
 * @returns {string} Generated column type
 */
function generateClearableFieldType(
  config: SnapshotFieldConfig,
  options: ColumnTypeOptions = {},
): {
  type: string;
  spelledTypes: ReadonlySet<SpelledColumnType>;
} {
  const { type } = mapToTsType(config.type, config.allowedValues, options);
  // A ColumnType cannot nest, so an alias contributes its own select and write
  // types to the slots rather than the alias itself. That inlines the
  // `Temporal.PlainDate`-style expansion as literal text, so this file needs its
  // own import of the type the expansion names wherever the alias itself would
  // otherwise have carried it.
  const alias = COLUMN_TYPE_ALIASES.get(type);
  const spelledTypes = alias?.spelledType ? new Set([alias.spelledType]) : NO_SPELLED_TYPES;
  if (alias) {
    const select = config.array ? `${alias.select}[]` : alias.select;
    const write = config.array ? `(${alias.write})[]` : alias.write;
    return {
      type: `ColumnType<${select} | null, ${write} | null, ${write} | null>`,
      spelledTypes,
    };
  }
  const base = config.array ? `${type}[]` : type;
  return {
    type: `ColumnType<${base} | null, ${base} | null, ${base} | null>`,
    spelledTypes,
  };
}

function generateOptionalToRequiredAliasColumnType(
  config: SnapshotFieldConfig,
  options: ColumnTypeOptions = {},
): { type: string; spelledTypes: ReadonlySet<SpelledColumnType> } | null {
  if (config.type === "enum" || config.type === "nested") return null;

  // The select slot has to stay nullable for existing rows, so the alias cannot
  // fill the property on its own and its expansion spells out the slots instead.
  // That inlines the `Temporal.PlainDate`-style expansion as literal text, so
  // this file needs its own import of the type the expansion names wherever the
  // alias itself would otherwise have carried it.
  const columnType = mapFieldTypeToColumnType(config.type, options);
  const alias = COLUMN_TYPE_ALIASES.get(columnType);
  if (!alias) return null;
  const select = config.array ? `${alias.select}[]` : alias.select;
  const write = config.array ? `(${alias.write})[]` : alias.write;

  return {
    type: `ColumnType<${select} | null, ${write}, ${write}>`,
    spelledTypes: alias.spelledType ? new Set([alias.spelledType]) : NO_SPELLED_TYPES,
  };
}

/**
 * Generate field type from snapshot field config
 * @param {SnapshotFieldConfig} config - Field configuration
 * @param {boolean} isOptionalToRequired - Whether this field is changing from optional to required
 * @param {EnumValueChange} [enumValueChange] - Enum value change info if applicable
 * @param options - The column type options, such as `temporal` for Temporal column types
 * instead of the `Date`/`string` defaults
 * @returns {{ type: string; usedUtilityType?: UsedUtilityType; usedColumnType: boolean; usedArrayColumnType: boolean; spelledTypes: ReadonlySet<SpelledColumnType> }} Generated type string and utility type usage
 */
function generateFieldType(
  config: SnapshotFieldConfig,
  isOptionalToRequired: boolean,
  enumValueChange?: EnumValueChange,
  options: ColumnTypeOptions = {},
): {
  type: string;
  usedUtilityType?: UsedUtilityType | undefined;
  usedColumnType: boolean;
  usedArrayColumnType: boolean;
  spelledTypes: ReadonlySet<SpelledColumnType>;
} {
  // Handle enum value changes specially
  if (enumValueChange) {
    return {
      type: generateEnumChangeColumnType(enumValueChange, config),
      usedColumnType: true,
      usedArrayColumnType: false,
      spelledTypes: NO_SPELLED_TYPES,
    };
  }

  // Get base type
  let baseType: string;
  let usedUtilityType: UsedUtilityType | undefined;

  if (config.type === "enum") {
    const enumValues = config.allowedValues?.map((v) => v.value) ?? [];
    baseType = enumValues.length > 0 ? formatEnumUnion(enumValues) : "string";
  } else {
    const mapped = mapToTsType(config.type, undefined, options);
    baseType = mapped.type;
    usedUtilityType = mapped.usedUtilityType;
  }

  if (isOptionalToRequired) {
    const aliasColumnType = generateOptionalToRequiredAliasColumnType(config, options);
    if (aliasColumnType) {
      return {
        type: aliasColumnType.type,
        usedColumnType: true,
        usedArrayColumnType: false,
        spelledTypes: aliasColumnType.spelledTypes,
      };
    }
  }

  // Apply array modifier. Kysely only unwraps a ColumnType at the top level of a
  // table property, so an array of a ColumnType-shaped alias wraps the alias in
  // ArrayColumnType instead of nesting it.
  let type = baseType;
  if (config.array) {
    if (COLUMN_TYPE_ALIASES.has(baseType)) {
      const arrayType = `ArrayColumnType<${baseType}>`;
      return {
        type: config.required ? arrayType : `${arrayType} | null`,
        usedUtilityType,
        usedColumnType: false,
        usedArrayColumnType: true,
        spelledTypes: NO_SPELLED_TYPES,
      };
    }
    const needsParens =
      config.type === "enum" && config.allowedValues && config.allowedValues.length > 0;
    type = needsParens ? `(${baseType})[]` : `${baseType}[]`;
  }

  // Handle nullable/required modifiers
  if (isOptionalToRequired) {
    // For fields changing from optional to required:
    // SELECT returns T | null (existing data might be null)
    // INSERT/UPDATE requires T (must provide a value)
    return {
      type: `ColumnType<${type} | null, ${type}, ${type}>`,
      usedUtilityType,
      usedColumnType: true,
      usedArrayColumnType: false,
      spelledTypes: NO_SPELLED_TYPES,
    };
  }

  if (!config.required) {
    type = `${type} | null`;
  }

  return {
    type,
    usedUtilityType,
    usedColumnType: false,
    usedArrayColumnType: false,
    spelledTypes: NO_SPELLED_TYPES,
  };
}

/**
 * Write db.ts file for a migration
 * @param {SchemaSnapshot} previousSnapshot - Schema before the migration
 * @param {string} migrationsDir - Migrations directory path
 * @param {number} migrationNumber - Migration number
 * @param {MigrationDiff} [diff] - The migration's diff; without one, the types follow
 * `previousSnapshot`
 * @param expandPlans - Field changes carried through temporary fields
 * @param options - The column type options, such as `temporal` for Temporal column types
 * instead of the `Date`/`string` defaults
 * @returns {Promise<string>} Path to the written file
 */
export async function writeDbTypesFile(
  previousSnapshot: SchemaSnapshot,
  migrationsDir: string,
  migrationNumber: number,
  diff?: MigrationDiff,
  expandPlans: readonly ExpandContractPlan[] = [],
  options: ColumnTypeOptions = {},
): Promise<string> {
  const content = generateDbTypesFromSnapshot(previousSnapshot, diff, expandPlans, options);
  const filePath = getMigrationFilePath(migrationsDir, migrationNumber, "db");
  await fs.writeFile(filePath, content);
  return filePath;
}
