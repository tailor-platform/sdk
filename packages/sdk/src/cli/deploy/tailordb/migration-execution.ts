import { type MessageInitShape } from "@bufbuild/protobuf";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, toError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning } from "#/cli/errors/warnings";
import { fetchAllTolerant, type OperatorClient } from "#/cli/platform/client";
import {
  reconstructSnapshotFromMigrations,
  isMigrationRestricted,
  type SchemaSnapshot,
  type SnapshotGqlPermission,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import {
  generateTailorDBTypeManifestFromSnapshot,
  protoGqlPermission,
} from "#/cli/tailordb/migrate/snapshot-manifest";
import { applyDeployedIndexOrder, withLocalOrder } from "#/cli/tailordb/migrate/snapshot-order";
import type { TailorDBDeployInput } from "#/cli/tailordb/migrate/schema-checks";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";
import type { NamespacedNames } from "#/cli/tailordb/publish-events";
import type { NamespacedEntry, TailorDBChangeSet } from "./plan";
import type { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";

type MigrationTableSettings = {
  bulkUpsert: boolean;
  publishRecordEvents: boolean;
  disableGqlOperations?:
    | {
        create: boolean;
        update: boolean;
        delete: boolean;
        read: boolean;
      }
    | undefined;
  tailordbType?: MessageInitShape<typeof TailorDBTypeSchema> | undefined;
};

export type MigrationRestrictionState = Map<string, Map<string, MigrationTableSettings>>;

/**
 * Tables as the workspace had them when the running or next migration starts, keyed by
 * {@link namespacedTableKey}.
 */
export type LiveTables = Map<string, MessageInitShape<typeof TailorDBTypeSchema>>;

/**
 * Capture the settings and table names active immediately before migration writes.
 * @param client - Operator client instance
 * @param workspaceId - Target workspace ID
 * @param namespaceNames - Migrating namespaces to inspect
 * @param keptTables - Protected tables to leave out, so no step restricts them
 * @returns Settings keyed by namespace and table name
 */
export async function captureMigrationRestrictionState(
  client: OperatorClient,
  workspaceId: string,
  namespaceNames: ReadonlySet<string>,
  keptTables: NamespacedNames,
): Promise<MigrationRestrictionState> {
  const state: MigrationRestrictionState = new Map();
  for (const namespaceName of namespaceNames) {
    const types = await fetchAllTolerant(async (pageToken, maxPageSize) => {
      const { tailordbTypes, nextPageToken } = await client.listTailorDBTypes({
        workspaceId,
        namespaceName,
        pageToken,
        pageSize: maxPageSize,
      });
      return [tailordbTypes, nextPageToken];
    });
    const settingsByTable = new Map<string, MigrationTableSettings>();
    for (const type of types) {
      const settings = type.schema?.settings;
      if (!type.name || keptTables.has(namespaceName, type.name)) continue;
      settingsByTable.set(type.name, {
        bulkUpsert: settings?.bulkUpsert ?? false,
        publishRecordEvents: settings?.publishRecordEvents ?? false,
        // Defensive: the generated client always populates these bools, so the
        // fallbacks only guard a hand-built client and keep the shape identical
        // to resolveMigrationSnapshotSettings, whose settings come from a
        // MessageInitShape that declares the fields optional.
        // oxlint-disable typescript/no-unnecessary-condition
        ...(settings?.disableGqlOperations && {
          disableGqlOperations: {
            create: settings.disableGqlOperations.create ?? false,
            update: settings.disableGqlOperations.update ?? false,
            delete: settings.disableGqlOperations.delete ?? false,
            read: settings.disableGqlOperations.read ?? false,
          },
        }),
        // oxlint-enable typescript/no-unnecessary-condition
        tailordbType: structuredClone(type),
      });
    }
    state.set(namespaceName, settingsByTable);
  }
  return state;
}

/**
 * List the captured tables as the workspace has them.
 * @param captured - Settings and tables active before migration writes
 * @returns The tables, for the steps of the deploy to keep up to date
 */
export function liveTablesOf(captured: MigrationRestrictionState): LiveTables {
  const liveTables: LiveTables = new Map();
  for (const [namespaceName, tables] of captured) {
    for (const [tableName, { tailordbType }] of tables) {
      if (tailordbType) liveTables.set(namespacedTableKey(namespaceName, tableName), tailordbType);
    }
  }
  return liveTables;
}

/**
 * Get the set of table names affected by a migration
 * @param {PendingMigration} migration - Pending migration
 * @returns {Set<string>} Set of affected table names
 */
export function getAffectedTableNames(migration: PendingMigration): Set<string> {
  const tableNames = new Set<string>();
  for (const change of migration.diff.changes) {
    tableNames.add(change.tableName);
  }
  return tableNames;
}

/**
 * Key a table by its namespace, since table names are only unique within one.
 * @param namespaceName - Namespace of the table
 * @param tableName - Table name
 * @returns Namespace-qualified table key
 */
export function namespacedTableKey(namespaceName: string, tableName: string): string {
  return `${namespaceName}/${tableName}`;
}

export function entriesOfNamespace<T extends NamespacedEntry>(
  entries: readonly T[],
  namespaceName: string,
): T[] {
  return entries.filter((entry) => entry.request.namespaceName === namespaceName);
}

/**
 * How to undo the GraphQL permission a migration's Pre-phase wrote for a table:
 * restore `previous`, or delete the permission when there was none before.
 */
export type GqlPermissionUndo = Map<string, GqlPermissionUndoEntry>;

export type GqlPermissionUndoEntry = {
  previous?:
    | NonNullable<TailorDBChangeSet["gqlPermission"]["updates"][number]["previousPermission"]>
    | undefined;
};

/**
 * Tables and GraphQL permissions an apply created, wrote, or took over (step 2), and the
 * permissions its cleanup removed, keyed by {@link namespacedTableKey}.
 */
interface ProcessedTables {
  created: Set<string>;
  gqlPermissionsProcessed: Set<string>;
  gqlPermissionsRemovedByCleanup: Set<string>;
}

/** Tables and GraphQL permissions an apply deleted, keyed by {@link namespacedTableKey}. */
export interface DeletedResources {
  types: Set<string>;
  gqlPermissions: Set<string>;
}

/**
 * Per-migration schema lookups of one apply.
 *
 * Only the initial baseline `0000/schema.json` is stored on disk; later migrations
 * ship `diff.json` only. To get the schema state AFTER migration N we replay the
 * initial snapshot through all diffs up to N via `reconstructSnapshotFromMigrations`.
 * Results are memoized per (namespace, migration number).
 */
export interface MigrationSnapshotCache {
  load(migration: PendingMigration): SchemaSnapshot;
}

function createMigrationSnapshotCache(): MigrationSnapshotCache {
  const cache = new Map<string, SchemaSnapshot>();
  return {
    load(migration) {
      const key = `${migration.namespace}/${migration.number}`;
      let snapshot = cache.get(key);
      if (!snapshot) {
        const reconstructed = reconstructSnapshotFromMigrations(
          migration.migrationsDir,
          migration.number,
        );
        if (!reconstructed) {
          throw CLIError({
            code: "MIGRATION_HISTORY_INVALID",
            message: `Cannot reconstruct snapshot for ${migration.namespace} migration ${migration.number}: no migrations found in ${migration.migrationsDir}`,
          });
        }
        snapshot = reconstructed;
        cache.set(key, snapshot);
      }
      return snapshot;
    },
  };
}

/** What one apply has created, taken over, deleted, and read so far, which later steps read to decide what to write. */
export interface ApplyTracking {
  processedTables: ProcessedTables;
  deletedResources: DeletedResources;
  migrationSnapshots: MigrationSnapshotCache;
}

/**
 * Start tracking one apply.
 * @returns Tracking with nothing recorded
 */
export function createApplyTracking(): ApplyTracking {
  return {
    processedTables: {
      created: new Set(),
      gqlPermissionsProcessed: new Set(),
      gqlPermissionsRemovedByCleanup: new Set(),
    },
    deletedResources: { types: new Set(), gqlPermissions: new Set() },
    migrationSnapshots: createMigrationSnapshotCache(),
  };
}

/** How the migration phases of one deploy write table settings. */
export type MigrationPhaseSettings = {
  tailorDBInputs: ReadonlyArray<TailorDBDeployInput>;
  /** Tables an enabled executor in this deploy subscribes to */
  executorUsedTables: NamespacedNames;
  /** Whether the migrating namespaces are in maintenance mode */
  restricted: boolean;
  /** Tables whose index field order is kept */
  liveTables: LiveTables | undefined;
};

/**
 * Give the indexes of a manifest the field order of the live table it is written to, in place.
 * @param manifest - Manifest a migration phase writes
 * @param namespaceName - Namespace of the table
 * @param phaseSettings - How this deploy's migration phases write table settings
 */
export function applyLiveIndexOrder(
  manifest: MessageInitShape<typeof TailorDBTypeSchema>,
  namespaceName: string,
  phaseSettings: MigrationPhaseSettings,
): void {
  const key = namespacedTableKey(namespaceName, manifest.name ?? "");
  applyDeployedIndexOrder(manifest, phaseSettings.liveTables?.get(key));
}

/**
 * Generate the manifest a migration phase writes for a snapshot table.
 * @param recordedType - Snapshot table to write
 * @param namespaceName - Namespace of the table
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @returns Table manifest
 */
export function generateMigrationPhaseManifest(
  recordedType: TailorDBSnapshotType,
  namespaceName: string,
  phaseSettings: MigrationPhaseSettings,
): MessageInitShape<typeof TailorDBTypeSchema> {
  const local = phaseSettings.tailorDBInputs.find((input) => input.namespace === namespaceName);
  const namespaceGqlOperations = local?.config.gqlOperations;
  const snapshotType = withLocalOrder(recordedType, local?.types[recordedType.name]);
  const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
    // Overrides a declared `publishEvents: true`, which `subscribed` cannot.
    suppressRecordEvents: phaseSettings.restricted,
    suppressGqlMutations: phaseSettings.restricted,
    // A checkpoint may opt out of publishing that a later migration in this
    // deploy turns back on for a subscribing executor.
    subscribed:
      snapshotType.settings?.publishEvents !== false &&
      phaseSettings.executorUsedTables.has(namespaceName, snapshotType.name),
    namespaceGqlOperations,
  });
  applyLiveIndexOrder(manifest, namespaceName, phaseSettings);
  return manifest;
}

/**
 * Update the live tables with those a committed migration wrote or deleted.
 * @param phaseSettings - How this deploy's migration phases write table settings, updated in place
 * @param namespaceName - Namespace of the migration
 * @param snapshot - Schema state the migration produced
 * @param tableNames - Tables the migration wrote or deleted
 */
export function recordMigratedTables(
  phaseSettings: MigrationPhaseSettings,
  namespaceName: string,
  snapshot: SchemaSnapshot,
  tableNames: ReadonlySet<string>,
): void {
  for (const tableName of tableNames) {
    const key = namespacedTableKey(namespaceName, tableName);
    const table = snapshot.tables[tableName];
    if (table) {
      const manifest = generateMigrationPhaseManifest(table, namespaceName, phaseSettings);
      phaseSettings.liveTables?.set(key, manifest);
    } else {
      phaseSettings.liveTables?.delete(key);
    }
  }
}

/**
 * Create the GraphQL permission a snapshot defines for a table this deploy created from that
 * snapshot, so the namespace holds the schema a later deploy verifies a resumed migration against.
 * The migration that removes the table deletes the permission first.
 * @param tracking - What this apply has done so far
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespaceName - Namespace of the table
 * @param tableName - Table this deploy created
 * @param permission - GraphQL permission the snapshot defines for the table, if any
 */
export async function createSnapshotGqlPermission(
  tracking: ApplyTracking,
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
  tableName: string,
  permission: SnapshotGqlPermission | undefined,
): Promise<void> {
  if (!permission) return;
  const key = namespacedTableKey(namespaceName, tableName);
  tracking.processedTables.gqlPermissionsProcessed.add(key);
  tracking.deletedResources.gqlPermissions.delete(key);
  await client.createTailorDBGQLPermission({
    workspaceId,
    namespaceName,
    typeName: tableName,
    permission: protoGqlPermission(permission),
  });
}

/**
 * Await every promise to settle, then throw the first rejection. Unlike
 * `Promise.all`, this never leaves sibling operations in flight after a failure,
 * so a following rollback cannot race with still-pending DDL.
 * @param promises - Promises (or already-resolved values) to await
 * @returns {Promise<void>} Resolves once all settle; rejects with the first failure
 */
export async function awaitAllSettledOrThrow(
  promises: ReadonlyArray<Promise<unknown> | undefined>,
): Promise<void> {
  const results = await Promise.allSettled(
    promises.filter((promise): promise is Promise<unknown> => promise !== undefined),
  );
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) {
    throw rejected.reason;
  }
}

/**
 * Rewrite tables that can publish records or accept GraphQL mutations, with
 * migration restrictions applied or removed from the given snapshot.
 *
 * Writes the snapshot's schema rather than the config's, so this never enforces
 * a change whose migration has not run — the same reason the per-migration
 * phases build from a checkpoint.
 * @param client - Operator client instance
 * @param params - Namespace, snapshot, subscriber set, and direction
 */
type RewriteRestrictedTablesParams = {
  workspaceId: string;
  namespaceName: string;
  snapshot: SchemaSnapshot;
  input: TailorDBDeployInput;
  executorUsedTables: NamespacedNames;
  settingsState?: ReadonlyMap<string, MigrationTableSettings> | undefined;
  restricted: boolean;
  liveTables: LiveTables | undefined;
  continueOnError?: boolean | undefined;
};

type RestrictedTablesRewrite = { failedTables: string[]; firstError?: Error | undefined };

/** Tables of one namespace that kept their migration restrictions. */
export type RestrictedTables = { namespace: string; tables: string[] };

export const RESTRICTION_EFFECT =
  "the GraphQL create, update, and delete operations and bulk upsert are disabled, and record events are not published";

const RESTRICTED_TABLES_RECOVERY =
  "Deploy again: once it finishes, the deploy writes the tables' configured settings back.";

interface LeftRestrictedOptions {
  /** How the tables are released. */
  recovery?: string | undefined;
  /** Whether tables stay restricted although none of them can be named. */
  namesUnknown?: boolean | undefined;
  /** Failure that left them restricted, whose message is printed last. */
  cause?: unknown;
}

type LeftRestrictedType =
  | "migrationPartiallyApplied"
  | "migrationRestorationFailed"
  | "migrationRollbackIncomplete";

/** The facts {@link warnTablesLeftRestricted} adds to the context of its warning. */
type LeftRestrictedFacts = Pick<
  CLIWarning<"migrationPartiallyApplied">["context"],
  "restrictedTables" | "error"
>;

/** What left tables restricted, as the warning that reports them starts. */
export type LeftRestrictedReason = {
  [T in LeftRestrictedType]: {
    type: T;
    message: string;
    context: Omit<CLIWarning<T>["context"], keyof LeftRestrictedFacts>;
  };
}[LeftRestrictedType];

/**
 * Warn about tables that keep their migration restrictions, and how they are released.
 * @param reason - What left the tables restricted
 * @param restricted - The tables, by namespace
 * @param options - How the tables are released, whether their names are unknown, and the
 * failure behind them
 */
export function warnTablesLeftRestricted(
  reason: LeftRestrictedReason,
  restricted: readonly RestrictedTables[],
  options: LeftRestrictedOptions = {},
): void {
  const { recovery, namesUnknown = false, cause } = options;
  const causeSuffix = cause === undefined ? "" : ` Reason: ${toError(cause).message}`;
  const tables = restricted.filter((entry) => entry.tables.length > 0);
  const facts: LeftRestrictedFacts = {
    restrictedTables: tables,
    ...(cause === undefined ? {} : { error: errorToJson(cause).error }),
  };
  if (tables.length === 0) {
    const suggestion = recovery ?? (namesUnknown ? RESTRICTED_TABLES_RECOVERY : undefined);
    reportWarning(
      leftRestrictedWarning(
        reason,
        {
          message: `${reason.message}${causeSuffix}`,
          ...(suggestion ? { suggestion } : {}),
        },
        facts,
      ),
    );
    return;
  }
  reportWarning(
    leftRestrictedWarning(
      reason,
      {
        message:
          `${reason.message} Still restricted (${RESTRICTION_EFFECT}): ` +
          `${tables.map((entry) => `namespace '${entry.namespace}': ${entry.tables.join(", ")}`).join("; ")}.` +
          causeSuffix,
        suggestion: recovery ?? RESTRICTED_TABLES_RECOVERY,
      },
      facts,
    ),
  );
}

function leftRestrictedWarning(
  reason: LeftRestrictedReason,
  text: Pick<CLIWarning, "message" | "suggestion">,
  facts: LeftRestrictedFacts,
): CLIWarning<LeftRestrictedType> {
  // One case per type, since TypeScript cannot match a union's context to its type otherwise.
  switch (reason.type) {
    case "migrationPartiallyApplied":
      return { ...text, type: reason.type, context: { ...reason.context, ...facts } };
    case "migrationRestorationFailed":
      return { ...text, type: reason.type, context: { ...reason.context, ...facts } };
    case "migrationRollbackIncomplete":
      return { ...text, type: reason.type, context: { ...reason.context, ...facts } };
  }
}

async function rewriteRestrictedTables(
  client: OperatorClient,
  params: RewriteRestrictedTablesParams,
): Promise<RestrictedTablesRewrite> {
  const {
    workspaceId,
    namespaceName,
    snapshot,
    input,
    executorUsedTables,
    settingsState,
    restricted,
    liveTables,
    continueOnError = false,
  } = params;
  const phaseSettings: MigrationPhaseSettings = {
    tailorDBInputs: [input],
    executorUsedTables,
    restricted,
    liveTables,
  };
  let firstError: Error | undefined;
  const failedTables: string[] = [];
  const tableNames = new Set([...Object.keys(snapshot.tables), ...(settingsState?.keys() ?? [])]);
  for (const tableName of tableNames) {
    try {
      const snapshotType = snapshot.tables[tableName];
      const activeSettings = settingsState?.get(tableName);
      if (settingsState && !activeSettings) continue;
      if (restricted && (!activeSettings || isMigrationRestricted(activeSettings))) continue;
      const tailordbType = snapshotType
        ? generateMigrationPhaseManifest(snapshotType, namespaceName, phaseSettings)
        : activeSettings?.tailordbType
          ? structuredClone(activeSettings.tailordbType)
          : undefined;
      if (!tailordbType?.schema) continue;
      tailordbType.schema.settings ??= {};
      const settings = tailordbType.schema.settings;
      if (restricted) {
        settings.bulkUpsert = false;
        settings.publishRecordEvents = false;
        settings.disableGqlOperations = Object.assign(settings.disableGqlOperations ?? {}, {
          create: true,
          update: true,
          delete: true,
          read: activeSettings?.disableGqlOperations?.read ?? false,
        });
      }
      if (!restricted && activeSettings) {
        settings.bulkUpsert = activeSettings.bulkUpsert;
        settings.publishRecordEvents = activeSettings.publishRecordEvents;
        if (activeSettings.disableGqlOperations) {
          settings.disableGqlOperations = Object.assign(
            settings.disableGqlOperations ?? {},
            activeSettings.disableGqlOperations,
          );
        } else {
          delete settings.disableGqlOperations;
        }
      }
      await client.updateTailorDBType({ workspaceId, namespaceName, tailordbType });
      liveTables?.set(namespacedTableKey(namespaceName, tableName), tailordbType);
    } catch (error) {
      if (!continueOnError) throw error;
      failedTables.push(tableName);
      firstError ??= error instanceof Error ? error : toError(error);
    }
  }
  return { failedTables, firstError };
}

/**
 * Resolve the settings represented by a committed migration snapshot.
 *
 * Intermediate snapshots may intentionally conflict with executors from the
 * final deployment. They still need restorable settings if a later migration
 * fails, so explicit snapshot values win without re-running that final-state
 * conflict check.
 * @param snapshot - Committed schema snapshot
 * @param input - TailorDB deploy input for the namespace
 * @param executorUsedTables - Tables an enabled executor in this deploy subscribes to
 * @returns Settings keyed by table name
 */
export function resolveMigrationSnapshotSettings(
  snapshot: SchemaSnapshot,
  input: TailorDBDeployInput,
  executorUsedTables: NamespacedNames,
): Map<string, MigrationTableSettings> {
  const settingsByTable = new Map<string, MigrationTableSettings>();
  for (const [tableName, snapshotType] of Object.entries(snapshot.tables)) {
    const settings = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
      subscribed: false,
      namespaceGqlOperations: input.config.gqlOperations,
    }).schema?.settings;
    if (!settings) continue;
    settingsByTable.set(tableName, {
      bulkUpsert: settings.bulkUpsert ?? false,
      publishRecordEvents:
        snapshotType.settings?.publishEvents ?? executorUsedTables.has(input.namespace, tableName),
      ...(settings.disableGqlOperations && {
        disableGqlOperations: {
          create: settings.disableGqlOperations.create ?? false,
          update: settings.disableGqlOperations.update ?? false,
          delete: settings.disableGqlOperations.delete ?? false,
          read: settings.disableGqlOperations.read ?? false,
        },
      }),
    });
  }
  return settingsByTable;
}

/**
 * Replace the captured settings of checkpoint tables that an interrupted
 * deploy left in maintenance mode with the checkpoint's own settings, so this
 * deploy releases them even if its migrations fail.
 * @param capturedSettings - Settings captured before this deploy's migrations, keyed by table name
 * @param snapshot - Schema of the checkpoint the maintenance-mode record names
 * @param input - TailorDB deploy input for the namespace
 * @param executorUsedTables - Tables an enabled executor in this deploy subscribes to
 * @returns Settings keyed by table name
 */
export function releaseRecordedMaintenanceMode(
  capturedSettings: ReadonlyMap<string, MigrationTableSettings>,
  snapshot: SchemaSnapshot,
  input: TailorDBDeployInput,
  executorUsedTables: NamespacedNames,
): Map<string, MigrationTableSettings> {
  const checkpointSettings = resolveMigrationSnapshotSettings(snapshot, input, executorUsedTables);
  return new Map(
    [...capturedSettings].map(([tableName, settings]) => {
      const released = checkpointSettings.get(tableName);
      return [tableName, released && isMigrationRestricted(settings) ? released : settings];
    }),
  );
}

/**
 * Warn about the tables whose record events maintenance mode withholds.
 * @param settings - Table settings from before maintenance mode, by namespace
 * @param heldUntilDeployEnds - Whether maintenance mode outlasts the migrations
 */
export function warnRecordEventsNotPublished(
  settings: MigrationRestrictionState,
  heldUntilDeployEnds: boolean,
): void {
  const end = heldUntilDeployEnds ? "this deploy finishes" : "the pending migrations finish";
  for (const [namespace, settingsByTable] of settings) {
    const tables = [...settingsByTable]
      .filter(([, { publishRecordEvents }]) => publishRecordEvents)
      .map(([tableName]) => tableName);
    if (tables.length === 0) continue;
    reportWarning({
      type: "migrationRecordEventsNotPublished",
      message:
        `Namespace '${namespace}' publishes no record events until ${end}. ` +
        `Rows that resolvers, executors, or workflows create, update, or delete in these tables before that never publish an event: ${tables.join(", ")}.`,
      suggestion:
        "Check whether those changes need handling after this deploy. To avoid them, stop what writes to these tables before you deploy migrations.",
      context: { namespace, tables },
    });
  }
}

/**
 * Stop record event publishing and GraphQL mutations across each migrating namespace.
 *
 * The per-migration phases only rewrite tables some pending diff names, so a
 * data-only migration — an empty diff carrying only a script — would leave the
 * whole namespace unrestricted while its script runs. Restrictions therefore
 * use the schema in place when the deploy starts.
 * @param client - Operator client instance
 * @param snapshots - Schema in place in each namespace when the deploy starts
 * @param restrictionState - Settings and tables active before migration writes
 * @param tailorDBInputs - TailorDB deploy inputs for the run
 * @param executorUsedTables - Tables an enabled executor subscribes to
 * @param workspaceId - Target workspace ID
 * @param liveTables - Tables whose index field order is kept, updated in place
 */
export async function applyMigrationRestrictions(
  client: OperatorClient,
  snapshots: ReadonlyMap<string, SchemaSnapshot>,
  restrictionState: MigrationRestrictionState,
  tailorDBInputs: ReadonlyArray<TailorDBDeployInput>,
  executorUsedTables: NamespacedNames,
  workspaceId: string,
  liveTables: LiveTables | undefined,
): Promise<void> {
  for (const [namespaceName, snapshot] of snapshots) {
    const input = tailorDBInputs.find((entry) => entry.namespace === namespaceName);
    if (!input) continue;
    await rewriteRestrictedTables(client, {
      workspaceId,
      namespaceName,
      snapshot,
      input,
      executorUsedTables,
      settingsState: restrictionState.get(namespaceName) ?? new Map(),
      restricted: true,
      liveTables,
    });
  }
}

/**
 * Restore normal event publishing and GraphQL operations after migrations.
 *
 * Uses the latest schema that settled in each namespace: that of the last migration
 * that completed its post-phase, with, under --no-schema-check, the local definitions
 * applied after every migration committed. If a later migration fails, this avoids
 * applying schema changes that never settled.
 *
 * Callers must run this even when the migration loop throws because a committed
 * checkpoint drops its migration from the next run's pending set.
 * @param client - Operator client instance
 * @param snapshots - Latest schema that settled in each migrating namespace
 * @param settingsToRestore - Settings of the latest schema that settled, including exact active settings for snapshot-external tables
 * @param tailorDBInputs - TailorDB deploy inputs for the run
 * @param executorUsedTables - Tables an enabled executor subscribes to
 * @param workspaceId - Target workspace ID
 * @param maintenanceMode - Whether this deploy restricted the migrating namespaces
 * @param liveTables - Tables whose index field order is kept, or `undefined` for the order of the code
 * @param testAgain - What to do after a failure in a migration test, in place of deploying again
 */
export async function restoreMigrationRestrictions(
  client: OperatorClient,
  snapshots: ReadonlyMap<string, SchemaSnapshot>,
  settingsToRestore: MigrationRestrictionState | undefined,
  tailorDBInputs: ReadonlyArray<TailorDBDeployInput>,
  executorUsedTables: NamespacedNames,
  workspaceId: string,
  maintenanceMode: boolean,
  liveTables: LiveTables | undefined,
  testAgain: string | undefined,
): Promise<void> {
  let firstError: Error | undefined;
  const unrestored: RestrictedTables[] = [];
  for (const [namespaceName, snapshot] of snapshots) {
    const input = tailorDBInputs.find((entry) => entry.namespace === namespaceName);
    if (!input) continue;
    try {
      const rewrite = await rewriteRestrictedTables(client, {
        workspaceId,
        namespaceName,
        snapshot,
        input,
        executorUsedTables,
        settingsState: settingsToRestore?.get(namespaceName),
        restricted: false,
        liveTables,
        continueOnError: true,
      });
      if (rewrite.firstError) {
        firstError ??= rewrite.firstError;
        unrestored.push({ namespace: namespaceName, tables: rewrite.failedTables });
      }
    } catch (error) {
      firstError ??= error instanceof Error ? error : toError(error);
      unrestored.push({ namespace: namespaceName, tables: [] });
    }
  }
  if (firstError !== undefined) {
    const carried = getErrorDiagnostics(firstError);
    throw withErrorDiagnostics(firstError, {
      code: "MIGRATION_RESTORE_FAILED",
      suggestion: [
        maintenanceMode
          ? `${testAgain ?? RESTRICTED_TABLES_RECOVERY} Tables that stay restricted: ${describeUnrestored(unrestored)}.`
          : `Tables whose settings could not be restored: ${describeUnrestored(unrestored)}. ${testAgain ?? "Check these tables in the workspace and repair their settings before retrying the deployment."}`,
        carried.suggestion,
      ]
        .filter(Boolean)
        .join(" "),
      context: { ...carried.context, unrestored },
    });
  }
}

/**
 * List the tables that restoring could not release, as `restoreMigrationRestrictions` reports them.
 * @param error - Error thrown by `restoreMigrationRestrictions`
 * @returns Tables that stay restricted, by namespace
 */
export function readUnrestoredTables(error: unknown): RestrictedTables[] {
  if (!(error instanceof Error)) return [];
  const unrestored = getErrorDiagnostics(error).context?.unrestored;
  return Array.isArray(unrestored) ? (unrestored as RestrictedTables[]) : [];
}

function describeUnrestored(unrestored: readonly RestrictedTables[]): string {
  return unrestored
    .map((entry) => `namespace '${entry.namespace}': ${entry.tables.join(", ") || "(unknown)"}`)
    .join("; ");
}
