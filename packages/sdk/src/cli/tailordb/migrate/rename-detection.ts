/**
 * Field and table rename detection for TailorDB migrations
 *
 * A rename has no dedicated platform API, so the diff decomposes it into
 * `field_removed` + `field_added` (`table_removed` + `table_added` for tables).
 * This module detects removed/added pairs that are compatible enough to be a
 * rename so that `migration generate` can ask the user (or accept
 * `--rename Table.oldField:newField` / `--rename OldTable:NewTable`) and record a single
 * `field_renamed` / `table_renamed` change instead.
 */

import { CLIError } from "#/cli/errors/errors";
import { collectForeignKeyReferences } from "#/utils/foreign-key-targets";
import { collectNestedMemberChanges, getNestedMember } from "./nested-members";
import {
  indexDifferences,
  SNAPSHOT_FIELD_BOOLEAN_PROPS,
  type NormalizedSchemaSnapshot,
  type SchemaSnapshot,
  type SnapshotFieldBooleanProp,
  type SnapshotFieldConfig,
  type TailorDBSnapshotType,
} from "./snapshot-types";
import type {
  FieldAddedChange,
  FieldRemovedChange,
  MigrationDiff,
  TableAddedChange,
  TableRemovedChange,
} from "./diff-calculator";

/** How a `migrateGenerate()` call and `tailor tailordb migration generate` take a rename. */
export const RENAMES_OPTION = "`renames` / `--rename`";

/**
 * A field rename, recorded in the migration instead of a removal and an addition
 * (`Table.oldField:newField` in `--rename`).
 *
 * **Beta:** This API may change in future releases.
 */
export interface FieldRenameSpec {
  /** Table of the field */
  tableName: string;
  /** Field name before the rename */
  previousFieldName: string;
  /** Field name after the rename */
  fieldName: string;
}

/** A rename that `migrateGenerate()` takes in `renames`. */
export type RenameSpec = FieldRenameSpec | TypeRenameSpec | NestedMemberRenameSpec;

/** A removal that `migrateGenerate()` takes in `drops`. */
export type DropSpec = FieldDropSpec | TypeDropSpec | NestedMemberDropSpec;

/**
 * A rename in the notation of `--rename`, such as `Table.oldField:newField`.
 * @param spec - Rename to write
 * @returns The rename as a `--rename` value
 */
export function formatRenameSpec(spec: RenameSpec): string {
  if ("previousTableName" in spec) return `${spec.previousTableName}:${spec.tableName}`;
  if ("previousPath" in spec) {
    return `${spec.tableName}.${spec.fieldName}.${spec.previousPath.join(".")}:${spec.path.at(-1) ?? ""}`;
  }
  return `${spec.tableName}.${spec.previousFieldName}:${spec.fieldName}`;
}

/**
 * A removal in the notation of `--drop`, such as `Table.field`.
 * @param spec - Removal to write
 * @returns The removal as a `--drop` value
 */
export function formatDropSpec(spec: DropSpec): string {
  return [
    spec.tableName,
    ...("fieldName" in spec ? [spec.fieldName] : []),
    ...("path" in spec ? spec.path : []),
  ].join(".");
}

/**
 * A removed field together with the added fields it could have been renamed to.
 */
export interface FieldRenameCandidate {
  tableName: string;
  removed: FieldRemovedChange;
  /** Compatible added fields in the same table, in diff order. */
  added: FieldAddedChange[];
}

/** Modifiers a rename may change, since the Pre-phase relaxes them. */
const RENAME_TOLERATED_BOOLEAN_PROPS = new Set<SnapshotFieldBooleanProp>([
  "index",
  "unique",
  "vector",
]);

/**
 * Attributes that must match wherever a value is copied with nothing relaxed
 * or converted: the members of a nested field and the fields of a renamed
 * table. Every rename comparator over such values reads this single list.
 */
const EXACT_COPY_PROPS = [
  "required",
  "scale",
] as const satisfies readonly (keyof SnapshotFieldConfig)[];

function hasSameExactCopyProps(before: SnapshotFieldConfig, after: SnapshotFieldConfig): boolean {
  return EXACT_COPY_PROPS.every((prop) => (before[prop] ?? null) === (after[prop] ?? null));
}

/**
 * For each table a change renames, the names it may have afterwards. A foreign
 * key that pointed at one of these tables keeps its target when it points at
 * one of those names; a foreign key to any other table must not change.
 */
export type RenamedTables = ReadonlyMap<string, ReadonlySet<string>>;

function keepsForeignKeyTarget(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
  renamedTables: RenamedTables | undefined,
): boolean {
  const previousTarget = before.foreignKeyType ?? "";
  const target = after.foreignKeyType ?? "";
  const renamedTo = renamedTables?.get(previousTarget);
  return renamedTo ? renamedTo.has(target) : previousTarget === target;
}

/**
 * Whether copying values from `before` into `after` preserves their meaning,
 * i.e. the removed + added pair can be treated as a rename.
 *
 * Serial fields are excluded because their values are platform-generated and
 * cannot be written by a migration script.
 * @param {SnapshotFieldConfig} before - Removed field's configuration
 * @param {SnapshotFieldConfig} after - Added field's configuration
 * @param {RenamedTables} [renamedTables] - Table renames a foreign key target may follow
 * @returns {boolean} True if the pair is rename-compatible
 */
export function isRenameCompatible(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
  renamedTables?: RenamedTables,
): boolean {
  if (before.type !== after.type) return false;
  for (const prop of SNAPSHOT_FIELD_BOOLEAN_PROPS) {
    if (RENAME_TOLERATED_BOOLEAN_PROPS.has(prop)) continue;
    if ((before[prop] ?? false) !== (after[prop] ?? false)) return false;
  }
  if (!keepsForeignKeyTarget(before, after, renamedTables)) return false;
  if ((before.foreignKeyField ?? "") !== (after.foreignKeyField ?? "")) return false;
  if (before.serial || after.serial) return false;
  if (before.type === "enum") {
    const afterValues = new Set((after.allowedValues ?? []).map((v) => v.value));
    if ((before.allowedValues ?? []).some((v) => !afterValues.has(v.value))) return false;
  }
  // Top-level `required` may differ: the Pre-phase relaxes it and the
  // scaffolded copy script carries a TODO to resolve nulls before the
  // Post-phase enforces it. Nested member constraints are never relaxed, so
  // the wholesale-copied nested structures must match exactly: same member
  // names, same requiredness and scale, recursively compatible members.
  const beforeNested = before.fields ?? {};
  const afterNested = after.fields ?? {};
  const beforeNames = Object.keys(beforeNested);
  const afterNames = Object.keys(afterNested);
  if (beforeNames.length !== afterNames.length) return false;
  for (const name of beforeNames) {
    const beforeMember = beforeNested[name];
    const afterMember = afterNested[name];
    if (!beforeMember || !afterMember) return false;
    if (!hasSameExactCopyProps(beforeMember, afterMember)) return false;
    if (!isRenameCompatible(beforeMember, afterMember, renamedTables)) return false;
  }
  return true;
}

/**
 * Find removed + added field pairs in a diff that could be renames.
 * @param {MigrationDiff} diff - Migration diff to scan
 * @param {SettledTableChanges} [settled] - Table renames and removals already decided
 * @returns {FieldRenameCandidate[]} Candidates in diff order (may be empty)
 */
export function findRenameCandidates(
  diff: MigrationDiff,
  settled?: SettledTableChanges,
): FieldRenameCandidate[] {
  const removedByType = new Map<string, FieldRemovedChange[]>();
  const addedByType = new Map<string, FieldAddedChange[]>();
  for (const change of diff.changes) {
    if (change.kind === "field_removed") {
      const list = removedByType.get(change.tableName) ?? [];
      list.push(change);
      removedByType.set(change.tableName, list);
    } else if (change.kind === "field_added") {
      const list = addedByType.get(change.tableName) ?? [];
      list.push(change);
      addedByType.set(change.tableName, list);
    }
  }

  const { renamedTables } = findTableRenames(diff, settled);
  const candidates: FieldRenameCandidate[] = [];
  for (const [tableName, removedChanges] of removedByType) {
    const addedChanges = addedByType.get(tableName);
    if (!addedChanges) continue;
    for (const removed of removedChanges) {
      const added = addedChanges.filter((a) =>
        isRenameCompatible(removed.before, a.after, renamedTables),
      );
      if (added.length > 0) {
        candidates.push({ tableName, removed, added });
      }
    }
  }
  return candidates;
}

/**
 * Whether a rename spec matches a removed + added field pair between two
 * snapshots: the old field existed before and is gone now, and the new field
 * exists now but did not before. Field compatibility is checked separately
 * when the diff is recomputed with the spec.
 * @param {FieldRenameSpec} spec - Rename spec to test
 * @param {SchemaSnapshot} previousSnapshot - Previous schema snapshot
 * @param {SchemaSnapshot} currentSnapshot - Current schema snapshot
 * @returns {boolean} True if the spec matches a removed + added pair
 */
export function renameSpecApplies(
  spec: FieldRenameSpec,
  previousSnapshot: SchemaSnapshot,
  currentSnapshot: SchemaSnapshot,
): boolean {
  const prevFields = previousSnapshot.tables[spec.tableName]?.fields;
  const currFields = currentSnapshot.tables[spec.tableName]?.fields;
  return Boolean(
    prevFields?.[spec.previousFieldName] &&
    !currFields?.[spec.previousFieldName] &&
    currFields?.[spec.fieldName] &&
    !prevFields[spec.fieldName],
  );
}

/**
 * Assert that every rename spec matches a compatible removed + added field
 * pair between the two normalized snapshots.
 * @param {NormalizedSchemaSnapshot} previous - Previous normalized snapshot
 * @param {NormalizedSchemaSnapshot} current - Current normalized snapshot
 * @param {readonly FieldRenameSpec[]} fieldRenames - Rename specs to validate
 * @param {readonly TypeRenameSpec[]} [typeRenames] - Confirmed table renames a foreign key target may follow
 */
export function assertValidFieldRenames(
  previous: NormalizedSchemaSnapshot,
  current: NormalizedSchemaSnapshot,
  fieldRenames: readonly FieldRenameSpec[],
  typeRenames: readonly TypeRenameSpec[] = [],
): void {
  const renamedTables = confirmedRenamedTables(typeRenames);
  const seen = new Set<string>();
  for (const rename of fieldRenames) {
    const { tableName, previousFieldName, fieldName } = rename;
    const label = `${tableName}.${previousFieldName}:${fieldName}`;
    for (const key of [`${tableName}.${previousFieldName}`, `${tableName}.${fieldName}`]) {
      if (seen.has(key)) {
        throw CLIError({
          code: "MIGRATION_RENAME_INVALID",
          message: `Field "${key}" appears in more than one rename.`,
        });
      }
      seen.add(key);
    }

    const prevType = previous.tables[tableName];
    const currType = current.tables[tableName];
    if (!prevType || !currType) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: table "${tableName}" must exist in both the previous and the current schema.`,
      });
    }
    const prevField = prevType.fields[previousFieldName];
    if (!prevField) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: field "${previousFieldName}" does not exist in the previous schema.`,
      });
    }
    if (currType.fields[previousFieldName]) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: field "${previousFieldName}" still exists in the current schema.`,
      });
    }
    const currField = currType.fields[fieldName];
    if (!currField) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: field "${fieldName}" does not exist in the current schema.`,
      });
    }
    if (prevType.fields[fieldName]) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: field "${fieldName}" already exists in the previous schema.`,
      });
    }
    if (!isRenameCompatible(prevField, currField, renamedTables)) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message:
          `Cannot rename ${label}: the fields are not rename-compatible ` +
          `(the field type, array-ness, and foreign key target must match, ` +
          `enum values must not be removed, nested member names, requiredness, decimal scale, ` +
          `and types must match recursively, and serial fields cannot be renamed).`,
      });
    }
  }
}

const RENAME_OPTION_PATTERN = /^([^.:\s]+)\.([^.:\s]+):([^.:\s]+)$/;

/**
 * Parse a `--rename` option value of the form `Table.oldField:newField`.
 * @param {string} value - Raw option value
 * @returns {FieldRenameSpec} Parsed rename spec
 */
export function parseRenameOption(value: string): FieldRenameSpec {
  const match = value.match(RENAME_OPTION_PATTERN);
  const [, tableName, previousFieldName, fieldName] = match ?? [];
  if (!tableName || !previousFieldName || !fieldName) {
    throw CLIError({
      code: "MIGRATION_RENAME_FLAG_INVALID",
      message: `Invalid --rename value "${value}". Expected format: "Table.oldField:newField".`,
      command: "tailordb migration generate",
    });
  }
  if (previousFieldName === fieldName) {
    throw CLIError({
      code: "MIGRATION_RENAME_FLAG_INVALID",
      message: `Invalid --rename value "${value}": old and new field names are identical.`,
      command: "tailordb migration generate",
    });
  }
  return { tableName, previousFieldName, fieldName };
}

/**
 * A field removal that is not a rename, so the field's rename candidates need no answer
 * (`Table.field` in `--drop`).
 *
 * **Beta:** This API may change in future releases.
 */
export interface FieldDropSpec {
  /** Table of the field */
  tableName: string;
  /** Removed field */
  fieldName: string;
}

const DROP_OPTION_PATTERN = /^([^.:\s]+)\.([^.:\s]+)$/;

/**
 * Parse a `--drop` option value of the form `Table.field`.
 * @param {string} value - Raw option value
 * @returns {FieldDropSpec} Parsed drop spec
 */
export function parseDropOption(value: string): FieldDropSpec {
  const match = value.match(DROP_OPTION_PATTERN);
  const [, tableName, fieldName] = match ?? [];
  if (!tableName || !fieldName) {
    throw CLIError({
      code: "MIGRATION_DROP_FLAG_INVALID",
      message: `Invalid --drop value "${value}". Expected format: "Table.field".`,
      command: "tailordb migration generate",
    });
  }
  return { tableName, fieldName };
}

/**
 * Whether a drop spec matches a field that was removed between two snapshots:
 * the field existed before and is gone now.
 * @param {FieldDropSpec} spec - Drop spec to test
 * @param {SchemaSnapshot} previousSnapshot - Previous schema snapshot
 * @param {SchemaSnapshot} currentSnapshot - Current schema snapshot
 * @returns {boolean} True if the spec matches a removed field
 */
export function dropSpecApplies(
  spec: FieldDropSpec,
  previousSnapshot: SchemaSnapshot,
  currentSnapshot: SchemaSnapshot,
): boolean {
  const prevFields = previousSnapshot.tables[spec.tableName]?.fields;
  const currFields = currentSnapshot.tables[spec.tableName]?.fields;
  return Boolean(prevFields?.[spec.fieldName] && !currFields?.[spec.fieldName]);
}

/**
 * A field whose type or array-ness change is converted through a temporary field in two
 * migrations (`Table.field` in `--expand-contract`).
 *
 * **Beta:** This API may change in future releases.
 */
export interface FieldExpandContractSpec {
  /** Table of the field */
  tableName: string;
  /** Field to convert */
  fieldName: string;
}

/**
 * Parse an `--expand-contract` option value of the form `Table.field`.
 * @param {string} value - Raw option value
 * @returns {FieldExpandContractSpec} Parsed spec
 */
export function parseExpandContractOption(value: string): FieldExpandContractSpec {
  const match = value.match(DROP_OPTION_PATTERN);
  const [, tableName, fieldName] = match ?? [];
  if (!tableName || !fieldName) {
    throw CLIError({
      code: "MIGRATION_EXPAND_CONTRACT_FLAG_INVALID",
      message: `Invalid --expand-contract value "${value}". Expected format: "Table.field".`,
      command: "tailordb migration generate",
    });
  }
  return { tableName, fieldName };
}

// ============================================================================
// Nested Member Renames
// ============================================================================

/**
 * A rename of a member inside a nested field (`Table.field.oldMember:newMember` in `--rename`).
 * Both paths start below the top-level field and share the same parent.
 *
 * **Beta:** This API may change in future releases.
 */
export interface NestedMemberRenameSpec {
  /** Table of the nested field */
  tableName: string;
  /** Top-level nested field containing the member */
  fieldName: string;
  /** Member path before the rename */
  previousPath: string[];
  /** Member path after the rename */
  path: string[];
}

/**
 * A removed nested member together with the added siblings it could have been
 * renamed to.
 */
export interface NestedMemberRenameCandidate {
  tableName: string;
  fieldName: string;
  previousPath: string[];
  removed: SnapshotFieldConfig;
  /** Compatible added sibling names, in diff order. */
  added: string[];
}

/**
 * Whether copying values from `before` into `after` preserves their meaning
 * for members inside a nested field. The Pre-phase relaxes nothing but the
 * new member's requiredness, so unlike a top-level rename the requiredness,
 * foreign key target, scale, hooks, and validations must match as well as the
 * type and array-ness. Index, unique, and vector may differ as for top-level
 * renames. Enum values may be added but not removed, serial members cannot be
 * renamed, and nested members must match recursively. Description and
 * default values may differ.
 * @param {SnapshotFieldConfig} before - Removed member's configuration
 * @param {SnapshotFieldConfig} after - Added member's configuration
 * @returns {boolean} True if the pair is rename-compatible
 */
export function isNestedMemberRenameCompatible(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
): boolean {
  if (before.type !== after.type) return false;
  if (!hasSameExactCopyProps(before, after)) return false;
  for (const prop of SNAPSHOT_FIELD_BOOLEAN_PROPS) {
    if (RENAME_TOLERATED_BOOLEAN_PROPS.has(prop)) continue;
    if ((before[prop] ?? false) !== (after[prop] ?? false)) return false;
  }
  if ((before.foreignKeyType ?? "") !== (after.foreignKeyType ?? "")) return false;
  if ((before.foreignKeyField ?? "") !== (after.foreignKeyField ?? "")) return false;
  if (before.serial || after.serial) return false;
  if ((before.hooks?.create?.expr ?? "") !== (after.hooks?.create?.expr ?? "")) return false;
  if ((before.hooks?.update?.expr ?? "") !== (after.hooks?.update?.expr ?? "")) return false;
  const beforeValidate = before.validate ?? [];
  const afterValidate = after.validate ?? [];
  if (beforeValidate.length !== afterValidate.length) return false;
  for (const [index, beforeRule] of beforeValidate.entries()) {
    const afterRule = afterValidate[index];
    if ((beforeRule.script?.expr ?? "") !== (afterRule?.script?.expr ?? "")) return false;
    if (beforeRule.errorMessage !== afterRule?.errorMessage) return false;
  }
  if (before.type === "enum") {
    const afterValues = new Set((after.allowedValues ?? []).map((v) => v.value));
    if ((before.allowedValues ?? []).some((v) => !afterValues.has(v.value))) return false;
  }
  const beforeMembers = before.fields ?? {};
  const afterMembers = after.fields ?? {};
  const beforeNames = Object.keys(beforeMembers);
  if (beforeNames.length !== Object.keys(afterMembers).length) return false;
  for (const name of beforeNames) {
    const beforeMember = beforeMembers[name];
    const afterMember = Object.hasOwn(afterMembers, name) ? afterMembers[name] : undefined;
    if (!beforeMember || !afterMember) return false;
    if (!isNestedMemberRenameCompatible(beforeMember, afterMember)) return false;
  }
  return true;
}

/**
 * Whether two member paths have the same length and the same parent path.
 * @param {readonly string[]} a - First member path
 * @param {readonly string[]} b - Second member path
 * @returns {boolean} True if the paths name siblings
 */
export function haveSameParent(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.slice(0, -1).every((segment, index) => segment === b[index]);
}

/**
 * Find removed members inside nested fields that a compatible added sibling
 * could be the renamed form of.
 * @param {MigrationDiff} diff - Migration diff to scan
 * @returns {NestedMemberRenameCandidate[]} Candidates in diff order (may be empty)
 */
export function findNestedMemberRenameCandidates(
  diff: MigrationDiff,
): NestedMemberRenameCandidate[] {
  const candidates: NestedMemberRenameCandidate[] = [];
  for (const change of diff.changes) {
    if (change.kind !== "field_modified") continue;
    const memberChanges = collectNestedMemberChanges(change.before, change.after);
    for (const removed of memberChanges) {
      if (removed.kind !== "removed") continue;
      const added = memberChanges
        .filter(
          (candidate) =>
            candidate.kind === "added" &&
            haveSameParent(candidate.path, removed.path) &&
            isNestedMemberRenameCompatible(removed.before, candidate.after),
        )
        .map((candidate) => candidate.path[candidate.path.length - 1])
        .filter((name): name is string => name !== undefined);
      if (added.length > 0) {
        candidates.push({
          tableName: change.tableName,
          fieldName: change.fieldName,
          previousPath: removed.path,
          removed: removed.before,
          added,
        });
      }
    }
  }
  return candidates;
}

/**
 * Whether a nested member rename spec matches a removed + added member pair
 * between two snapshots. Compatibility is checked separately when the diff is
 * recomputed with the spec.
 * @param {NestedMemberRenameSpec} spec - Rename spec to test
 * @param {SchemaSnapshot} previousSnapshot - Previous schema snapshot
 * @param {SchemaSnapshot} currentSnapshot - Current schema snapshot
 * @returns {boolean} True if the spec matches a removed + added pair
 */
export function nestedMemberRenameSpecApplies(
  spec: NestedMemberRenameSpec,
  previousSnapshot: SchemaSnapshot,
  currentSnapshot: SchemaSnapshot,
): boolean {
  const prevField = previousSnapshot.tables[spec.tableName]?.fields[spec.fieldName];
  const currField = currentSnapshot.tables[spec.tableName]?.fields[spec.fieldName];
  return Boolean(
    getNestedMember(prevField, spec.previousPath) &&
    !getNestedMember(currField, spec.previousPath) &&
    getNestedMember(currField, spec.path) &&
    !getNestedMember(prevField, spec.path),
  );
}

/**
 * Assert that every nested member rename spec matches a compatible removed +
 * added member pair between the two normalized snapshots.
 * @param {NormalizedSchemaSnapshot} previous - Previous normalized snapshot
 * @param {NormalizedSchemaSnapshot} current - Current normalized snapshot
 * @param {readonly NestedMemberRenameSpec[]} renames - Rename specs to validate
 */
export function assertValidNestedMemberRenames(
  previous: NormalizedSchemaSnapshot,
  current: NormalizedSchemaSnapshot,
  renames: readonly NestedMemberRenameSpec[],
): void {
  const seen = new Set<string>();
  for (const rename of renames) {
    const { tableName, fieldName, previousPath, path } = rename;
    const previousLabel = `${tableName}.${fieldName}.${previousPath.join(".")}`;
    const label = `${previousLabel}:${path[path.length - 1] ?? ""}`;
    for (const key of [previousLabel, `${tableName}.${fieldName}.${path.join(".")}`]) {
      if (seen.has(key)) {
        throw CLIError({
          code: "MIGRATION_RENAME_INVALID",
          message: `Member "${key}" appears in more than one rename.`,
        });
      }
      seen.add(key);
    }
    if (previousPath.length === 0 || !haveSameParent(previousPath, path)) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: the old and new member must share the same parent inside "${fieldName}".`,
      });
    }
    const prevField = previous.tables[tableName]?.fields[fieldName];
    const currField = current.tables[tableName]?.fields[fieldName];
    if (prevField?.type !== "nested" || currField?.type !== "nested") {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: "${tableName}.${fieldName}" must be a nested field in both the previous and the current schema.`,
      });
    }
    for (let depth = 0; depth < previousPath.length; depth++) {
      const ancestorPath = previousPath.slice(0, depth);
      const prevAncestor = getNestedMember(prevField, ancestorPath);
      const currAncestor = getNestedMember(currField, ancestorPath);
      if (
        prevAncestor?.type !== "nested" ||
        currAncestor?.type !== "nested" ||
        (prevAncestor.array ?? false) !== (currAncestor.array ?? false)
      ) {
        throw CLIError({
          code: "MIGRATION_RENAME_INVALID",
          message: `Cannot rename ${label}: ancestor "${[tableName, fieldName, ...ancestorPath].join(".")}" must keep its nested type and array-ness. Split the ancestor change and rename into separate migrations.`,
        });
      }
    }
    const prevMember = getNestedMember(prevField, previousPath);
    if (!prevMember) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: member "${previousPath.join(".")}" does not exist in the previous schema.`,
      });
    }
    if (getNestedMember(currField, previousPath)) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: member "${previousPath.join(".")}" still exists in the current schema.`,
      });
    }
    const currMember = getNestedMember(currField, path);
    if (!currMember) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: member "${path.join(".")}" does not exist in the current schema.`,
      });
    }
    if (getNestedMember(prevField, path)) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: member "${path.join(".")}" already exists in the previous schema.`,
      });
    }
    if (!isNestedMemberRenameCompatible(prevMember, currMember)) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message:
          `Cannot rename ${label}: the members are not rename-compatible ` +
          `(the member type, array-ness, requiredness, foreign key target, scale, ` +
          `hooks, and validations must match, enum values must not be removed, nested members ` +
          `must match recursively, and serial members cannot be renamed).`,
      });
    }
  }
}

const NESTED_MEMBER_RENAME_OPTION_PATTERN = /^([^.:\s]+)\.([^.:\s]+)((?:\.[^.:\s]+)+):([^.:\s]+)$/;

/**
 * Parse a `--rename` option value of the form `Table.field.member:newName`,
 * where `member` may be a deeper dotted path inside the nested field.
 * @param {string} value - Raw option value
 * @returns {NestedMemberRenameSpec} Parsed rename spec
 */
export function parseNestedMemberRenameOption(value: string): NestedMemberRenameSpec {
  const match = value.match(NESTED_MEMBER_RENAME_OPTION_PATTERN);
  const [, tableName, fieldName, memberPath, newName] = match ?? [];
  if (!tableName || !fieldName || !memberPath || !newName) {
    throw CLIError({
      code: "MIGRATION_RENAME_FLAG_INVALID",
      message: `Invalid --rename value "${value}". Expected format: "Table.field.member:newName".`,
      command: "tailordb migration generate",
    });
  }
  const previousPath = memberPath.slice(1).split(".");
  if (previousPath[previousPath.length - 1] === newName) {
    throw CLIError({
      code: "MIGRATION_RENAME_FLAG_INVALID",
      message: `Invalid --rename value "${value}": old and new member names are identical.`,
      command: "tailordb migration generate",
    });
  }
  return { tableName, fieldName, previousPath, path: [...previousPath.slice(0, -1), newName] };
}

/**
 * A removal of a member inside a nested field that is not a rename, so the member's rename
 * candidates need no answer (`Table.field.member` in `--drop`).
 *
 * **Beta:** This API may change in future releases.
 */
export interface NestedMemberDropSpec {
  /** Table of the nested field */
  tableName: string;
  /** Top-level nested field containing the member */
  fieldName: string;
  /** Path of the removed member below the top-level field */
  path: string[];
}

const NESTED_MEMBER_DROP_OPTION_PATTERN = /^([^.:\s]+)\.([^.:\s]+)((?:\.[^.:\s]+)+)$/;

/**
 * Parse a `--drop` option value of the form `Table.field.member`.
 * @param {string} value - Raw option value
 * @returns {NestedMemberDropSpec} Parsed drop spec
 */
export function parseNestedMemberDropOption(value: string): NestedMemberDropSpec {
  const match = value.match(NESTED_MEMBER_DROP_OPTION_PATTERN);
  const [, tableName, fieldName, memberPath] = match ?? [];
  if (!tableName || !fieldName || !memberPath) {
    throw CLIError({
      code: "MIGRATION_DROP_FLAG_INVALID",
      message: `Invalid --drop value "${value}". Expected format: "Table.field.member".`,
      command: "tailordb migration generate",
    });
  }
  return { tableName, fieldName, path: memberPath.slice(1).split(".") };
}

/**
 * Whether a nested member drop spec matches a member that was removed between
 * two snapshots: the member existed before and is gone now while its parent
 * still exists, so the spec names the removal itself rather than a descendant
 * of a removed parent.
 * @param {NestedMemberDropSpec} spec - Drop spec to test
 * @param {SchemaSnapshot} previousSnapshot - Previous schema snapshot
 * @param {SchemaSnapshot} currentSnapshot - Current schema snapshot
 * @returns {boolean} True if the spec matches a removed member
 */
export function nestedMemberDropSpecApplies(
  spec: NestedMemberDropSpec,
  previousSnapshot: SchemaSnapshot,
  currentSnapshot: SchemaSnapshot,
): boolean {
  const prevField = previousSnapshot.tables[spec.tableName]?.fields[spec.fieldName];
  const currField = currentSnapshot.tables[spec.tableName]?.fields[spec.fieldName];
  return Boolean(
    getNestedMember(prevField, spec.path) &&
    !getNestedMember(currField, spec.path) &&
    getNestedMember(currField, spec.path.slice(0, -1)),
  );
}

// ============================================================================
// Table Renames
// ============================================================================

/**
 * A table rename, recorded in the migration instead of a removal and an addition
 * (`OldTable:NewTable` in `--rename`).
 *
 * **Beta:** This API may change in future releases.
 */
export interface TypeRenameSpec {
  /** Table name before the rename */
  previousTableName: string;
  /** Table name after the rename */
  tableName: string;
}

/**
 * A removed table together with the added tables it could have been renamed to.
 */
export interface TypeRenameCandidate {
  removed: TableRemovedChange;
  /** Compatible added tables, in diff order. */
  added: TableAddedChange[];
}

function hasRequiredReferenceTo(field: SnapshotFieldConfig, tableName: string): boolean {
  if (field.foreignKeyType === tableName && field.required) return true;
  return Object.values(field.fields ?? {}).some((member) =>
    hasRequiredReferenceTo(member, tableName),
  );
}

/**
 * Find renamed tables that require each other: each of them has a required foreign key to the
 * next one, so no copy order finds the parent rows and none of them can be copied as null first.
 * @param tables - The tables as they were before the change, by name
 * @param renamed - Names of the tables renamed in the same change
 * @returns The tables of one such cycle, or undefined when there is none
 */
function findRequiredReferenceCycle(
  tables: ReadonlyMap<string, TailorDBSnapshotType>,
  renamed: ReadonlySet<string>,
): string[] | undefined {
  const requiredParents = (name: string): string[] => {
    const table = tables.get(name);
    if (!table) return [];
    return [
      ...new Set(
        collectForeignKeyReferences(table.fields)
          .filter((reference) => reference.required && renamed.has(reference.table))
          .map((reference) => reference.table),
      ),
    ].filter((parent) => parent !== name);
  };
  const visit = (name: string, path: string[]): string[] | undefined => {
    const at = path.indexOf(name);
    if (at >= 0) return path.slice(at);
    for (const parent of requiredParents(name)) {
      const cycle = visit(parent, [...path, name]);
      if (cycle) return cycle;
    }
    return undefined;
  };
  for (const name of renamed) {
    const cycle = visit(name, []);
    if (cycle) return cycle;
  }
  return undefined;
}

// The copy restores references one row at a time in id order, so a reference
// keyed to a column that is itself cleared during the copy can be restored
// before the row it points at has its key back.
function hasSelfReferenceKeyedToSelfReference(table: TailorDBSnapshotType): boolean {
  return collectForeignKeyReferences(table.fields).some(
    (reference) =>
      reference.table === table.name &&
      reference.field !== undefined &&
      table.fields[reference.field]?.foreignKeyType === table.name,
  );
}

// Clearing the references inside a nested value makes distinct values equal
// (`{ parentID: A }` and `{ parentID: B }` both become `{ parentID: null }`),
// so a unique constraint over that value fails the copy before the restore.
function hasUniqueNestedSelfReference(table: TailorDBSnapshotType): boolean {
  const uniqueFields = new Set(
    Object.values(table.indexes ?? {}).flatMap((index) => (index.unique ? index.fields : [])),
  );
  return Object.entries(table.fields).some(
    ([name, field]) =>
      field.fields !== undefined &&
      (field.unique || uniqueFields.has(name)) &&
      collectForeignKeyReferences(field.fields).some((reference) => reference.table === table.name),
  );
}

function isTypeRenameFieldCompatible(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
  renamedTables: RenamedTables,
): boolean {
  if (!isRenameCompatible(before, after, renamedTables)) return false;
  if (!hasSameExactCopyProps(before, after)) return false;
  if ((before.unique ?? false) !== (after.unique ?? false)) return false;

  for (const [name, beforeMember] of Object.entries(before.fields ?? {})) {
    const afterMember = after.fields?.[name];
    if (!afterMember || !isTypeRenameFieldCompatible(beforeMember, afterMember, renamedTables)) {
      return false;
    }
  }
  return true;
}

function sameIndexes(before: TailorDBSnapshotType, after: TailorDBSnapshotType): boolean {
  const beforeIndexes = before.indexes ?? {};
  const afterIndexes = after.indexes ?? {};
  const names = Object.keys(beforeIndexes);
  if (names.length !== Object.keys(afterIndexes).length) return false;
  return names.every((name) => {
    const beforeIndex = beforeIndexes[name];
    const afterIndex = Object.hasOwn(afterIndexes, name) ? afterIndexes[name] : undefined;
    return (
      beforeIndex !== undefined &&
      afterIndex !== undefined &&
      indexDifferences(beforeIndex, afterIndex).length === 0
    );
  });
}

/**
 * Whether copying every row of `before` into `after` preserves the data, i.e.
 * the removed + added table pair can be treated as a rename.
 *
 * A renamed table is created with its full constraints in the Pre-phase (there
 * is no relaxation machinery for a fresh table), so the shape must match
 * strictly: same field names with the same type, array-ness, required/unique
 * constraints, foreign key target (references to the table itself and to
 * `renamedTables` compare against the new name), and scale; enum values must
 * not be removed; indexes must match.
 * Serial values cannot be written by a script and file contents are not
 * copied by SQL, so tables with serial or file fields are never candidates.
 * Name-derived and data-independent surfaces (pluralForm, description,
 * settings, permissions, hooks, validations, relationships) may differ.
 * @param {TailorDBSnapshotType} before - Removed table's snapshot
 * @param {TailorDBSnapshotType} after - Added table's snapshot
 * @param {RenamedTables} [renamedTables] - Other table renames a foreign key target may follow
 * @returns {boolean} True if the pair is rename-compatible
 */
export function isTypeRenameCompatible(
  before: TailorDBSnapshotType,
  after: TailorDBSnapshotType,
  renamedTables?: RenamedTables,
): boolean {
  if (Object.keys(before.files ?? {}).length > 0 || Object.keys(after.files ?? {}).length > 0) {
    return false;
  }

  if (hasSelfReferenceKeyedToSelfReference(before) || hasUniqueNestedSelfReference(before)) {
    return false;
  }

  const withSelf = new Map(renamedTables).set(before.name, new Set([after.name]));
  const beforeFieldNames = Object.keys(before.fields);
  const afterFieldNames = Object.keys(after.fields);
  if (beforeFieldNames.length !== afterFieldNames.length) return false;
  const targetRenames = new Map<string, Set<string>>();
  for (const fieldName of beforeFieldNames) {
    const beforeField = before.fields[fieldName];
    const afterField = after.fields[fieldName];
    if (!beforeField || !afterField) return false;
    // A required self-referential foreign key cannot survive the copy: the
    // batched insert cannot order rows parent-first and the two-phase
    // backfill needs the column to accept null first.
    if (hasRequiredReferenceTo(beforeField, before.name)) return false;
    if (!isTypeRenameFieldCompatible(beforeField, afterField, withSelf)) return false;
    collectForeignKeyTargetRenames(beforeField, afterField, targetRenames);
  }
  if ([...targetRenames.values()].some((names) => names.size > 1)) return false;

  return sameIndexes(before, after);
}

function collectForeignKeyTargetRenames(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
  targetRenames: Map<string, Set<string>>,
): void {
  if (before.foreignKeyType && after.foreignKeyType) {
    const names = targetRenames.get(before.foreignKeyType) ?? new Set();
    targetRenames.set(before.foreignKeyType, names.add(after.foreignKeyType));
  }
  for (const [name, beforeMember] of Object.entries(before.fields ?? {})) {
    const afterMember = after.fields?.[name];
    if (afterMember) collectForeignKeyTargetRenames(beforeMember, afterMember, targetRenames);
  }
}

function confirmedRenamedTables(typeRenames: readonly TypeRenameSpec[]): Map<string, Set<string>> {
  const renamedTables = new Map<string, Set<string>>();
  for (const { previousTableName, tableName } of typeRenames) {
    const names = renamedTables.get(previousTableName) ?? new Set();
    renamedTables.set(previousTableName, names.add(tableName));
  }
  return renamedTables;
}

/**
 * Table renames and removals decided before the diff records them, by
 * `renames` / `drops`.
 */
export interface SettledTableChanges {
  typeRenames: readonly TypeRenameSpec[];
  typeDrops: readonly TypeDropSpec[];
}

/** The table renames of a diff: those decided, and the removed tables that could still be one. */
interface TableRenames {
  renamedTables: RenamedTables;
  candidates: TypeRenameCandidate[];
}

function withRenames(renamedTables: RenamedTables): Set<string> {
  return new Set([...renamedTables].filter(([, names]) => names.size > 0).map(([name]) => name));
}

/**
 * The table renames a diff records or `settled` confirms, and those the other
 * removed + added tables could still be confirmed as. Two removed tables that
 * reference each other are each a candidate only while the other one is.
 * @param {MigrationDiff} diff - Migration diff to scan
 * @param {SettledTableChanges} [settled] - Table renames and removals already decided
 * @returns {TableRenames} Confirmed and candidate table renames
 */
function findTableRenames(
  diff: MigrationDiff,
  settled: SettledTableChanges | undefined,
): TableRenames {
  const renamedTables = confirmedRenamedTables(settled?.typeRenames ?? []);
  const settledNames = new Set([
    ...renamedTables.keys(),
    ...[...renamedTables.values()].flatMap((names) => [...names]),
    ...(settled?.typeDrops ?? []).map((drop) => drop.tableName),
  ]);
  const removedChanges: TableRemovedChange[] = [];
  const addedChanges: TableAddedChange[] = [];
  for (const change of diff.changes) {
    if (change.kind === "table_renamed") {
      renamedTables.set(change.previousTableName, new Set([change.tableName]));
    } else if (change.kind === "table_removed" && !settledNames.has(change.tableName)) {
      removedChanges.push(change);
    } else if (change.kind === "table_added" && !settledNames.has(change.tableName)) {
      addedChanges.push(change);
    }
  }

  for (const removed of removedChanges) {
    renamedTables.set(removed.tableName, new Set(addedChanges.map((a) => a.tableName)));
  }
  let narrowed = true;
  while (narrowed) {
    narrowed = false;
    for (const removed of removedChanges) {
      const names = renamedTables.get(removed.tableName);
      for (const added of addedChanges) {
        if (
          names?.has(added.tableName) &&
          !isTypeRenameCompatible(removed.before, added.after, renamedTables)
        ) {
          names.delete(added.tableName);
          narrowed = true;
        }
      }
    }
  }

  const befores = new Map<string, TailorDBSnapshotType>();
  for (const change of diff.changes) {
    if (change.kind === "table_removed") befores.set(change.tableName, change.before);
    else if (change.kind === "table_renamed") befores.set(change.previousTableName, change.before);
  }
  const candidateNames = new Set(removedChanges.map((removed) => removed.tableName));
  for (
    let cycle = findRequiredReferenceCycle(befores, withRenames(renamedTables));
    cycle;
    cycle = findRequiredReferenceCycle(befores, withRenames(renamedTables))
  ) {
    const members = cycle.filter((name) => candidateNames.has(name));
    if (members.length === 0) break;
    for (const name of members) renamedTables.delete(name);
  }

  const candidates: TypeRenameCandidate[] = [];
  for (const removed of removedChanges) {
    const names = renamedTables.get(removed.tableName);
    const added = addedChanges.filter((a) => names?.has(a.tableName));
    if (added.length > 0) {
      candidates.push({ removed, added });
    } else {
      renamedTables.delete(removed.tableName);
    }
  }
  return { renamedTables, candidates };
}

/**
 * Find removed + added table pairs in a diff that could be renames.
 * @param {MigrationDiff} diff - Migration diff to scan
 * @param {SettledTableChanges} [settled] - Table renames and removals already decided
 * @returns {TypeRenameCandidate[]} Candidates in diff order (may be empty)
 */
export function findTypeRenameCandidates(
  diff: MigrationDiff,
  settled?: SettledTableChanges,
): TypeRenameCandidate[] {
  return findTableRenames(diff, settled).candidates;
}

/**
 * Whether a table rename spec matches a removed + added table pair between two
 * snapshots: the old table existed before and is gone now, and the new table
 * exists now but did not before. Type compatibility is checked separately
 * when the diff is recomputed with the spec.
 * @param {TypeRenameSpec} spec - Rename spec to test
 * @param {SchemaSnapshot} previousSnapshot - Previous schema snapshot
 * @param {SchemaSnapshot} currentSnapshot - Current schema snapshot
 * @returns {boolean} True if the spec matches a removed + added pair
 */
export function typeRenameSpecApplies(
  spec: TypeRenameSpec,
  previousSnapshot: SchemaSnapshot,
  currentSnapshot: SchemaSnapshot,
): boolean {
  return Boolean(
    previousSnapshot.tables[spec.previousTableName] &&
    !currentSnapshot.tables[spec.previousTableName] &&
    currentSnapshot.tables[spec.tableName] &&
    !previousSnapshot.tables[spec.tableName],
  );
}

/**
 * Assert that every table rename spec matches a compatible removed + added
 * table pair between the two normalized snapshots.
 * @param {NormalizedSchemaSnapshot} previous - Previous normalized snapshot
 * @param {NormalizedSchemaSnapshot} current - Current normalized snapshot
 * @param {readonly TypeRenameSpec[]} typeRenames - Rename specs to validate
 */
export function assertValidTypeRenames(
  previous: NormalizedSchemaSnapshot,
  current: NormalizedSchemaSnapshot,
  typeRenames: readonly TypeRenameSpec[],
): void {
  const renamedTables = confirmedRenamedTables(typeRenames);
  const seen = new Set<string>();
  for (const rename of typeRenames) {
    const { previousTableName, tableName } = rename;
    const label = `${previousTableName}:${tableName}`;
    for (const key of [previousTableName, tableName]) {
      if (seen.has(key)) {
        throw CLIError({
          code: "MIGRATION_RENAME_INVALID",
          message: `Table "${key}" appears in more than one rename.`,
        });
      }
      seen.add(key);
    }

    const prevType = previous.tables[previousTableName];
    if (!prevType) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: table "${previousTableName}" does not exist in the previous schema.`,
      });
    }
    if (current.tables[previousTableName]) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: table "${previousTableName}" still exists in the current schema.`,
      });
    }
    const currType = current.tables[tableName];
    if (!currType) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: table "${tableName}" does not exist in the current schema.`,
      });
    }
    if (previous.tables[tableName]) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message: `Cannot rename ${label}: table "${tableName}" already exists in the previous schema.`,
      });
    }
    if (!isTypeRenameCompatible(prevType, currType, renamedTables)) {
      throw CLIError({
        code: "MIGRATION_RENAME_INVALID",
        message:
          `Cannot rename ${label}: the tables are not rename-compatible ` +
          `(every field must keep its name, type, array-ness, required/unique constraints, ` +
          `foreign key target, and scale, enum values must not be removed, indexes must match, ` +
          `self-referential foreign keys must be optional, ` +
          `and tables with serial or file fields cannot be renamed).`,
      });
    }
  }
  const cycle = findRequiredReferenceCycle(
    new Map(Object.entries(previous.tables)),
    new Set(typeRenames.map((rename) => rename.previousTableName)),
  );
  if (cycle) {
    throw CLIError({
      code: "MIGRATION_RENAME_INVALID",
      message:
        `Cannot rename ${cycle.join(", ")}: the tables require each other through required ` +
        `foreign keys, so no copy can find the rows its foreign key points to. ` +
        `Make one of the foreign keys optional in a separate migration first.`,
    });
  }
}

const TYPE_RENAME_OPTION_PATTERN = /^([^.:\s]+):([^.:\s]+)$/;

/**
 * Parse a `--rename` option value of the form `OldTable:NewTable`.
 * @param {string} value - Raw option value
 * @returns {TypeRenameSpec} Parsed rename spec
 */
export function parseTypeRenameOption(value: string): TypeRenameSpec {
  const match = value.match(TYPE_RENAME_OPTION_PATTERN);
  const [, previousTableName, tableName] = match ?? [];
  if (!previousTableName || !tableName) {
    throw CLIError({
      code: "MIGRATION_RENAME_FLAG_INVALID",
      message: `Invalid --rename value "${value}". Expected format: "Table.oldField:newField" or "OldTable:NewTable".`,
      command: "tailordb migration generate",
    });
  }
  if (previousTableName === tableName) {
    throw CLIError({
      code: "MIGRATION_RENAME_FLAG_INVALID",
      message: `Invalid --rename value "${value}": old and new table names are identical.`,
      command: "tailordb migration generate",
    });
  }
  return { previousTableName, tableName };
}

/**
 * A table removal that is not a rename, so the table's rename candidates need no answer
 * (`Table` in `--drop`).
 *
 * **Beta:** This API may change in future releases.
 */
export interface TypeDropSpec {
  /** Removed table */
  tableName: string;
}

const TYPE_DROP_OPTION_PATTERN = /^([^.:\s]+)$/;

/**
 * Parse a `--drop` option value of the form `Table`.
 * @param {string} value - Raw option value
 * @returns {TypeDropSpec} Parsed drop spec
 */
export function parseTypeDropOption(value: string): TypeDropSpec {
  const match = value.match(TYPE_DROP_OPTION_PATTERN);
  const [, tableName] = match ?? [];
  if (!tableName) {
    throw CLIError({
      code: "MIGRATION_DROP_FLAG_INVALID",
      message: `Invalid --drop value "${value}". Expected format: "Table.field" or "Table".`,
      command: "tailordb migration generate",
    });
  }
  return { tableName };
}

/**
 * Whether a table drop spec matches a table that was removed between two
 * snapshots: the table existed before and is gone now.
 * @param {TypeDropSpec} spec - Drop spec to test
 * @param {SchemaSnapshot} previousSnapshot - Previous schema snapshot
 * @param {SchemaSnapshot} currentSnapshot - Current schema snapshot
 * @returns {boolean} True if the spec matches a removed table
 */
export function typeDropSpecApplies(
  spec: TypeDropSpec,
  previousSnapshot: SchemaSnapshot,
  currentSnapshot: SchemaSnapshot,
): boolean {
  return Boolean(
    previousSnapshot.tables[spec.tableName] && !currentSnapshot.tables[spec.tableName],
  );
}
