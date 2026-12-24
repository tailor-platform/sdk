import * as fs from "node:fs";
import * as path from "pathe";
import { omitUndefined } from "#/utils/omit-undefined";
import { SCHEMA_SNAPSHOT_VERSION, type MigrationDiff } from "../diff-calculator";
import type { TailorDBType } from "#/parser/service/tailordb/types";
import type {
  RebaselineMarker,
  SchemaSnapshot,
  SnapshotFieldConfig,
  TailorDBSnapshotType,
} from "../snapshot";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  TailorDBType as ProtoTailorDBType,
  TailorDBType_FieldConfigSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";

/** A deployed table as `listTailorDBTypes` returns it, as a plain object rather than a message */
export type RemoteTailorDBType = Exclude<
  MessageInitShape<typeof TailorDBTypeSchema>,
  ProtoTailorDBType
>;

/**
 * Parsed-table shape consumed by createSnapshotFromLocalTypes / createSnapshotType;
 * produces the same snapshot table as {@link snapshotType}.
 * @param {string} name - Table name
 * @returns {TailorDBType} Minimal parsed TailorDB table
 */
export function parsedType(name: string): TailorDBType {
  return {
    name,
    pluralForm: `${name}s`,
    fields: {
      id: { name: "id", config: { type: "uuid", required: true } },
      name: { name: "name", config: { type: "string", required: true } },
    },
    settings: {},
    forwardRelationships: {},
    backwardRelationships: {},
    permissions: {},
  };
}

/**
 * Snapshot field config with the given type, optional unless overridden.
 * @param type - Field type name
 * @param overrides - Properties to set on top of the default
 * @returns {SnapshotFieldConfig} Snapshot field config
 */
export function snapshotField(
  type: string,
  overrides: Partial<SnapshotFieldConfig> = {},
): SnapshotFieldConfig {
  return { type, required: false, ...overrides };
}

/**
 * Snapshot-shaped counterpart of {@link parsedType}
 * @param {string} name - Table name
 * @returns {TailorDBSnapshotType} Minimal snapshot table
 */
export function snapshotType(name: string): TailorDBSnapshotType {
  return {
    name,
    pluralForm: `${name}s`,
    fields: {
      id: { type: "uuid", required: true },
      name: { type: "string", required: true },
    },
  };
}

/**
 * Deployed counterpart of {@link snapshotType} with the given fields: `id` is a uuid, the others strings
 * @param {string} name - Table name
 * @param {string[]} fieldNames - Field names, required unless listed in `optionalFields`
 * @param {string[]} optionalFields - The fields that are optional
 * @returns {RemoteTailorDBType} Deployed table as the platform returns it
 */
export function remoteType(
  name: string,
  fieldNames: string[],
  optionalFields: string[] = [],
): RemoteTailorDBType {
  const fields: Record<string, MessageInitShape<typeof TailorDBType_FieldConfigSchema>> = {};
  for (const fieldName of fieldNames) {
    fields[fieldName] = {
      type: fieldName === "id" ? "uuid" : "string",
      required: !optionalFields.includes(fieldName),
      array: false,
      index: false,
      unique: false,
      foreignKey: false,
      description: "",
      allowedValues: [],
      validate: [],
      fields: {},
    };
  }
  return { name, schema: { fields } };
}

/**
 * {@link remoteType} with the settings a migration's maintenance mode writes
 * @param {string} name - Table name
 * @param {string[]} fieldNames - Field names, required unless listed in `optionalFields`
 * @param {string[]} optionalFields - The fields that are optional
 * @returns {RemoteTailorDBType} Deployed table in maintenance mode
 */
export function restrictedRemoteType(
  name: string,
  fieldNames: string[],
  optionalFields: string[] = [],
): RemoteTailorDBType {
  return {
    name,
    schema: omitUndefined({
      fields: remoteType(name, fieldNames, optionalFields).schema?.fields,
      settings: {
        bulkUpsert: false,
        publishRecordEvents: false,
        disableGqlOperations: { create: true, update: true, delete: true, read: false },
      },
    }),
  };
}

/**
 * Write a 0000 baseline schema snapshot into a migrations directory
 * @param {string} migrationsDir - Migrations directory path
 * @param {Record<string, TailorDBSnapshotType>} tables - Snapshot tables
 */
export function writeInitialSchema(
  migrationsDir: string,
  tables: Record<string, TailorDBSnapshotType>,
): void {
  const snapshot: SchemaSnapshot = {
    version: SCHEMA_SNAPSHOT_VERSION,
    namespace: "tailordb",
    createdAt: "2026-01-01T00:00:00.000Z",
    tables,
  };
  const dir = path.join(migrationsDir, "0000");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "schema.json"), JSON.stringify(snapshot));
}

/**
 * Record a re-baseline marker on the 0000 baseline schema snapshot of a migrations directory
 * @param {string} migrationsDir - Migrations directory path
 * @param {string} historyId - Migration history ID of the baseline
 * @param {Partial<Omit<RebaselineMarker, "historyId">>} overrides - Marker fields to override
 */
export function writeRebaselineMarker(
  migrationsDir: string,
  historyId: string,
  overrides: Partial<Omit<RebaselineMarker, "historyId">> = {},
): void {
  const schemaPath = path.join(migrationsDir, "0000", "schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf-8")) as SchemaSnapshot;
  const rebaseline: RebaselineMarker = {
    historyId,
    replacedHistoryId: null,
    replacedLatestMigration: 0,
    ...overrides,
  };
  fs.writeFileSync(schemaPath, JSON.stringify({ ...schema, rebaseline }));
}

/**
 * Write a numbered diff.json into a migrations directory
 * @param {string} migrationsDir - Migrations directory path
 * @param {number} number - Migration number
 * @param {unknown[]} changes - Diff change entries
 * @param {Partial<MigrationDiff>} overrides - Diff fields to override (e.g. requiresMigrationScript, scriptSkipped)
 */
export function writeDiff(
  migrationsDir: string,
  number: number,
  changes: unknown[],
  overrides: Partial<MigrationDiff> = {},
): void {
  const dir = path.join(migrationsDir, number.toString().padStart(4, "0"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "diff.json"),
    JSON.stringify({
      version: SCHEMA_SNAPSHOT_VERSION,
      namespace: "tailordb",
      createdAt: "2026-01-01T00:00:00.000Z",
      changes,
      hasBreakingChanges: false,
      breakingChanges: [],
      hasWarnings: false,
      warnings: [],
      requiresMigrationScript: false,
      ...overrides,
    }),
  );
}
