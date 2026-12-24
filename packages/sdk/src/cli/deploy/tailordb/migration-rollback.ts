import { isDeepStrictEqual } from "node:util";
import { errorToJson } from "#/cli/errors/error-json";
import { reportWarning } from "#/cli/errors/warnings";
import { type OperatorClient, isNotFoundError } from "#/cli/platform/client";
import { fetchRemoteMigrationState } from "#/cli/tailordb/migrate/remote-state";
import {
  formatMigrationNumber,
  reconstructSnapshotFromMigrations,
  INITIAL_SCHEMA_NUMBER,
} from "#/cli/tailordb/migrate/snapshot";
import { protoGqlPermission } from "#/cli/tailordb/migrate/snapshot-manifest";
import { logger } from "#/cli/ui/logger";
import { resourceTrn } from "../label";
import { isSameGqlPermission } from "./compare";
import {
  clearMigrationInProgress,
  isMigrationStartRefused,
  removeRunResources,
  rolledBackError,
  rollbackSkippedError,
} from "./migration";
import {
  type ApplyTracking,
  generateMigrationPhaseManifest,
  namespacedTableKey,
  type GqlPermissionUndo,
  type MigrationSnapshotCache,
  type MigrationPhaseSettings,
  resolveMigrationSnapshotSettings,
  type GqlPermissionUndoEntry,
  getAffectedTableNames,
} from "./migration-execution";
import {
  type RollbackLeftovers,
  type MigrationFlow,
  type MigrationAttempt,
  type RestorationState,
  type MigrationRunLog,
  deployCommandContext,
  tablesCreatedFromCheckpoint,
} from "./migration-flow";
import type { MigrationRunKind, PendingMigration } from "#/cli/tailordb/migrate/types";

/**
 * Roll a failed migration's schema back. A migration that asked to be rolled back, or whose `main`
 * run is recorded, clears its in-progress record first, because a record that survives a rollback
 * describes a schema the namespace no longer has. The functions get their previous code back before
 * the tables change, because that code works on the Pre-phase schema too, unless the Post-phase
 * stopped partway.
 * @param flow - Migration flow
 * @param attempt - Attempt that failed
 * @param restoration - What the tables return to, updated in place
 * @param runLog - Receives what the rollback could not revert
 * @param error - The failure that triggered the rollback
 * @param recordMayExist - Whether the migration may still be recorded as in progress; a failure that
 * settled the record itself, such as a Pre-phase schema error, leaves nothing to clear
 * @returns The error to raise in place of the failure
 */
export async function rollbackMigration(
  flow: MigrationFlow,
  attempt: MigrationAttempt,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  error: unknown,
  recordMayExist: boolean,
): Promise<unknown> {
  const { client, migrationContext, phaseSettings } = flow;
  const {
    migration,
    finalMigration,
    rollsBackOnFailure,
    runsMain,
    inProgress,
    resumesPrePhase,
    gqlPermissionUndo,
  } = attempt;
  const { workspaceId } = migrationContext;
  const kind = runsMain ? "main" : "steps";
  const clearsRecord = (rollsBackOnFailure || runsMain) && recordMayExist;
  const record = clearsRecord
    ? await clearRolledBackRecord(client, workspaceId, migration, kind)
    : "cleared";
  if (record !== "cleared") {
    runLog.partial.set(migration.namespace, migration);
    return rollbackSkippedError(
      migration,
      error,
      phaseSettings.restricted,
      { confirmed: record === "in-progress", kind },
      deployCommandContext(migrationContext),
    );
  }
  if (isMigrationStartRefused(error)) {
    if (error.code === "MIGRATION_CHECKPOINT_UNVERIFIED") {
      flow.previousFunctions?.keep(migration, "checkpointUnreadable", error.cause);
    } else {
      flow.previousFunctions?.keep(migration, "checkpointChanged");
    }
  } else if (inProgress) {
    flow.previousFunctions?.keep(migration, "earlierDeploy");
  } else {
    await flow.previousFunctions?.restore(migration);
  }
  const attemptedTables = new Set(attempt.attemptedTables);
  const createdTables =
    flow.pending.firstByNamespace.get(migration.namespace)?.number === migration.number
      ? tablesCreatedFromCheckpoint(flow, migration.namespace)
      : new Set<string>();
  for (const tableName of readRollbackScope(
    flow.tracking,
    migration,
    finalMigration,
    gqlPermissionUndo,
    resumesPrePhase,
    createdTables,
  )) {
    attemptedTables.add(tableName);
  }
  runLog.unrolledBack.push({
    migration,
    ...(await rollbackSingleMigrationAfterFailure(
      client,
      migration,
      workspaceId,
      phaseSettings,
      attemptedTables,
      gqlPermissionUndo,
    )),
  });
  if (rollsBackOnFailure || clearsRecord) {
    await removeRunResources(client, workspaceId, migration.namespace, migration.number);
  }
  if (isMigrationStartRefused(error)) return error;
  if (resumesPrePhase) settleRolledBackRestorationSettings(flow, migration, restoration);
  return rollsBackOnFailure ? rolledBackError(migration, error) : error;
}

/**
 * Read what the rollback has to undo beyond what this attempt recorded: the GraphQL permission each
 * table had at the prior checkpoint, and for a resumed migration also the tables an earlier deploy's
 * Pre-phase wrote. A table returns to a snapshot-derived permission only where an earlier deploy's
 * Pre-phase may have installed the one this deploy found: the migration is resumed, or that
 * permission is the one of the last pending migration, which SDK versions up to 2.58.0 installed in
 * every Pre-phase. Any other is what the workspace had, and the checkpoint's could allow more. A
 * failure to read the prior checkpoint is logged, so the rollback of this deploy's own
 * writes and the original error go ahead.
 * @param tracking - What this apply has done so far
 * @param migration - The migration being rolled back
 * @param finalMigration - The last pending migration of the namespace
 * @param gqlPermissionUndo - Undo records of this attempt, updated in place
 * @param resumed - Whether an earlier deploy may have applied the migration's Pre-phase
 * @param createdTables - Tables of the prior checkpoint that this deploy created
 * @returns The tables to roll back besides those this deploy wrote
 */
function readRollbackScope(
  tracking: ApplyTracking,
  migration: PendingMigration,
  finalMigration: PendingMigration,
  gqlPermissionUndo: GqlPermissionUndo,
  resumed: boolean,
  createdTables: ReadonlySet<string>,
): ReadonlySet<string> {
  const { migrationSnapshots, gqlPermissions } = tracking;
  try {
    const tables = resumed
      ? getPreMigrationTargetTableNames(migrationSnapshots, migration)
      : new Set<string>();
    const recordedTables = resumed ? new Set(gqlPermissionUndo.keys()) : undefined;
    const finalTables = migrationSnapshots.load(finalMigration).tables;
    for (const [tableName, undo] of gqlPermissionUndoFromSnapshots(
      migrationSnapshots,
      migration,
      finalMigration,
      recordedTables,
      createdTables,
    )) {
      const recorded = gqlPermissionUndo.get(tableName);
      const found = recorded
        ? recorded.previous
        : gqlPermissions.get(namespacedTableKey(migration.namespace, tableName));
      const finalGql = finalTables[tableName]?.permissions?.gql;
      const isWorkspacePermission =
        !resumed &&
        !createdTables.has(tableName) &&
        !(finalGql && isSameGqlPermission(found, protoGqlPermission(finalGql)));
      if (!isWorkspacePermission) gqlPermissionUndo.set(tableName, undo);
    }
    return tables;
  } catch (error) {
    reportWarning({
      type: "migrationRollbackFailed",
      message:
        `Could not read migration ${migration.namespace}/${formatMigrationNumber(migration.number)} or its prior checkpoint: ` +
        (error instanceof Error ? error.message : String(error)),
      context: { ...migrationWarningContext(migration), error: errorToJson(error).error },
    });
    logger.log("Only what this deploy wrote is rolled back.");
    return new Set();
  }
}

/**
 * Point the settings a rolled-back migration's tables are restored to at the schema they
 * returned to. The settings captured at the start of a deploy that resumes a migration, or runs
 * again one whose Pre-phase an earlier deploy left without recording it, are the restrictions that
 * deploy applied, which would stay in place after the rollback, also on a table the rollback deleted.
 * @param flow - Migration flow
 * @param migration - The migration that was rolled back
 * @param restoration - What the tables return to, updated in place
 */
function settleRolledBackRestorationSettings(
  flow: MigrationFlow,
  migration: PendingMigration,
  restoration: RestorationState,
): void {
  const input = flow.migrationContext.tailorDBInputs.find(
    (entry) => entry.namespace === migration.namespace,
  );
  const committedSnapshot = restoration.snapshots.get(migration.namespace);
  if (!input || !committedSnapshot) return;
  const settings = resolveMigrationSnapshotSettings(
    committedSnapshot,
    input,
    flow.migrationContext.executorUsedTables,
  );
  const migrationTables = flow.tracking.migrationSnapshots.load(migration).tables;
  for (const [tableName, captured] of restoration.settings.get(migration.namespace) ?? []) {
    if (!committedSnapshot.tables[tableName] && !migrationTables[tableName]) {
      settings.set(tableName, captured);
    }
  }
  restoration.settings.set(migration.namespace, settings);
}

type RecordState = "cleared" | "in-progress" | "unknown";

/**
 * Read whether the migration's record is gone with its checkpoint still the one before it, or
 * remains with that checkpoint. A record of another migration, a checkpoint that moved on, or a
 * state that cannot be read means a concurrent deploy may own the schema, so nothing is assumed.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param migration - Migration whose record was being cleared
 * @returns What the remote state confirms about the record
 */
async function readRecordState(
  client: OperatorClient,
  workspaceId: string,
  migration: PendingMigration,
): Promise<RecordState> {
  try {
    const state = await fetchRemoteMigrationState(
      client,
      resourceTrn(workspaceId, "tailordb", migration.namespace),
    );
    if (state.inProgressInvalid) return "unknown";
    const checkpoint = state.number ?? (migration.number === 1 ? 0 : null);
    if (checkpoint !== migration.number - 1) return "unknown";
    if (state.inProgress === null) return "cleared";
    return state.inProgress.number === migration.number ? "in-progress" : "unknown";
  } catch {
    return "unknown";
  }
}

async function clearRolledBackRecord(
  client: OperatorClient,
  workspaceId: string,
  migration: PendingMigration,
  kind: MigrationRunKind,
): Promise<RecordState> {
  const { namespace } = migration;
  try {
    await clearMigrationInProgress(client, workspaceId, namespace);
    return "cleared";
  } catch (error) {
    const state = await readRecordState(client, workspaceId, migration);
    if (state === "cleared") return state;
    reportWarning({
      type: "migrationInProgressRecordNotCleared",
      message:
        `Could not clear the in-progress record of migration ${namespace}/${formatMigrationNumber(migration.number)}: ` +
        (error instanceof Error ? error.message : String(error)),
      suggestion:
        "Its schema is left as it is, the migration stays in progress, and its tables stay in maintenance mode; " +
        (kind === "main"
          ? "settle it with 'tailor tailordb migration resolve'."
          : "deploy again to resume it."),
      context: { ...migrationWarningContext(migration), error: errorToJson(error).error },
    });
    return state;
  }
}

/**
 * Roll a failed migration's Pre-phase back, logging what could not be reverted.
 * Whether the tables it names stay restricted is for the caller to report once
 * restoration has had its chance to lift them.
 * @param client - Operator client instance
 * @param migration - The failed migration
 * @param workspaceId - Workspace ID
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @param attemptedTables - Tables the migration's phases touched
 * @param gqlPermissionUndo - How to undo each GraphQL permission this migration wrote
 * @returns What the rollback could not revert
 */
async function rollbackSingleMigrationAfterFailure(
  client: OperatorClient,
  migration: PendingMigration,
  workspaceId: string,
  phaseSettings: MigrationPhaseSettings,
  attemptedTables: ReadonlySet<string>,
  gqlPermissionUndo: GqlPermissionUndo,
): Promise<RollbackLeftovers> {
  const migrationLabel = `${migration.namespace}/${formatMigrationNumber(migration.number)}`;
  let leftovers: RollbackLeftovers;
  try {
    leftovers = await rollbackSingleMigrationPrePhase(
      client,
      migration,
      workspaceId,
      phaseSettings,
      attemptedTables,
      gqlPermissionUndo,
    );
  } catch (rollbackError) {
    reportWarning({
      type: "migrationRollbackFailed",
      message:
        `Failed to roll back migration ${migrationLabel}: ` +
        `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
      context: {
        ...migrationWarningContext(migration),
        error: errorToJson(rollbackError).error,
      },
    });
    leftovers = { tables: [...attemptedTables], permissions: [...gqlPermissionUndo.keys()] };
  }
  return leftovers;
}

/**
 * Revert a single migration's Pre-phase DDL to the prior checkpoint's schema.
 * @param client - Operator client instance
 * @param migration - The migration whose Pre-phase DDL must be reverted
 * @param workspaceId - Workspace ID
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @param attemptedTables - Tables whose schema this migration attempted to create or update
 * @param gqlPermissionUndo - How to undo each GraphQL permission this migration wrote
 * @returns What the rollback could not revert
 */
async function rollbackSingleMigrationPrePhase(
  client: OperatorClient,
  migration: PendingMigration,
  workspaceId: string,
  phaseSettings: MigrationPhaseSettings,
  attemptedTables: ReadonlySet<string>,
  gqlPermissionUndo: GqlPermissionUndo,
): Promise<RollbackLeftovers> {
  // The baseline migration has no prior checkpoint to revert to.
  if (migration.number <= INITIAL_SCHEMA_NUMBER) {
    return { tables: [...attemptedTables], permissions: [] };
  }
  if (attemptedTables.size === 0 && gqlPermissionUndo.size === 0) {
    return { tables: [], permissions: [] };
  }

  const priorSnapshot = reconstructSnapshotFromMigrations(
    migration.migrationsDir,
    migration.number - 1,
  );
  // Without the prior snapshot, pre-existing and new tables are indistinguishable;
  // deleting them all would be destructive, so leave the schema untouched.
  if (!priorSnapshot) {
    reportWarning({
      type: "migrationRollbackFailed",
      message:
        `Cannot roll back migration ${migration.namespace}/${formatMigrationNumber(migration.number)}: ` +
        `prior snapshot (migration ${formatMigrationNumber(migration.number - 1)}) could not be reconstructed. ` +
        "Leaving schema as-is; manual repair may be required.",
      context: migrationWarningContext(migration),
    });
    return { tables: [...attemptedTables], permissions: [...gqlPermissionUndo.keys()] };
  }
  reportWarning({
    type: "migrationRolledBack",
    message:
      `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} failed; ` +
      "rolling back its pre-migration schema changes.",
    context: migrationWarningContext(migration),
  });

  // Restore pre-existing tables before deleting new ones, so no restored table
  // still references a new table (e.g. a foreign key retargeted at a renamed
  // table) at the moment that table is deleted.
  const restoredTables = [...attemptedTables].flatMap((tableName) => {
    const priorTable = priorSnapshot.tables[tableName];
    return priorTable ? [{ tableName, priorTable }] : [];
  });
  const newTables = [...attemptedTables].filter((tableName) => !priorSnapshot.tables[tableName]);
  const leftRestricted: string[] = [];
  const leftPermissions: string[] = [];
  for (const { tableName, priorTable } of restoredTables) {
    try {
      const manifest = generateMigrationPhaseManifest(
        priorTable,
        migration.namespace,
        phaseSettings,
      );
      await client.updateTailorDBType({
        workspaceId,
        namespaceName: migration.namespace,
        tailordbType: manifest,
      });
    } catch (rollbackError) {
      leftRestricted.push(tableName);
      reportTableRollbackFailure(migration, tableName, rollbackError);
    }
  }

  for (const [tableName, undo] of gqlPermissionUndo) {
    if (!priorSnapshot.tables[tableName]) continue;
    try {
      await restoreGqlPermission(client, workspaceId, migration.namespace, tableName, undo);
    } catch (rollbackError) {
      leftPermissions.push(tableName);
      reportPermissionRollbackFailure(migration, tableName, "roll back", rollbackError);
    }
  }

  for (const tableName of newTables) {
    try {
      // New table: its GQL permission must go first (table deletion does not
      // cascade). The permission may not exist, so the delete is best-effort.
      await client
        .deleteTailorDBGQLPermission({
          workspaceId,
          namespaceName: migration.namespace,
          typeName: tableName,
        })
        .catch(() => undefined);
      await client.deleteTailorDBType({
        workspaceId,
        namespaceName: migration.namespace,
        tailordbTypeName: tableName,
      });
    } catch (rollbackError) {
      if (isNotFoundError(rollbackError)) continue;
      leftRestricted.push(tableName);
      reportTableRollbackFailure(migration, tableName, rollbackError);
    }
  }
  return { tables: [...new Set(leftRestricted)], permissions: [...new Set(leftPermissions)] };
}

function reportTableRollbackFailure(
  migration: PendingMigration,
  tableName: string,
  rollbackError: unknown,
): void {
  reportWarning({
    type: "migrationRollbackFailed",
    message:
      `Failed to roll back table '${tableName}' in namespace '${migration.namespace}': ` +
      `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
    context: {
      ...migrationWarningContext(migration),
      table: tableName,
      error: errorToJson(rollbackError).error,
    },
  });
}

function reportPermissionRollbackFailure(
  migration: PendingMigration,
  tableName: string,
  action: "roll back" | "write",
  error: unknown,
): void {
  reportWarning({
    type: "migrationRollbackFailed",
    message:
      `Failed to ${action} the GraphQL permission of table '${tableName}' in namespace '${migration.namespace}': ` +
      `${error instanceof Error ? error.message : String(error)}`,
    context: {
      ...migrationWarningContext(migration),
      permission: tableName,
      error: errorToJson(error).error,
    },
  });
}

/**
 * Give the tables this deploy created from a checkpoint that checkpoint's GraphQL permission, in
 * the namespaces whose first pending migration never started.
 * @param flow - Migration flow
 * @param restoration - What the tables return to, once its checkpoints are verified
 * @param runLog - What the migrations reached
 */
export async function restoreUnreachedCheckpointPermissions(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<void> {
  const { client, migrationContext } = flow;
  for (const [namespace, first] of flow.pending.firstByNamespace) {
    const snapshot = restoration.snapshots.get(namespace);
    if (!snapshot) continue;
    if ([...runLog.reached].some((reached) => reached.namespace === namespace)) continue;
    for (const tableName of tablesCreatedFromCheckpoint(flow, namespace)) {
      const gql = snapshot.tables[tableName]?.permissions?.gql;
      if (!gql) continue;
      try {
        await restoreGqlPermission(client, migrationContext.workspaceId, namespace, tableName, {
          previous: protoGqlPermission(gql),
        });
      } catch (error) {
        reportPermissionRollbackFailure(first, tableName, "write", error);
      }
    }
  }
}

function migrationWarningContext(migration: PendingMigration) {
  return { namespace: migration.namespace, migrationNumber: migration.number };
}

async function restoreGqlPermission(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
  tableName: string,
  undo: GqlPermissionUndoEntry,
): Promise<void> {
  const target = { workspaceId, namespaceName, typeName: tableName };
  if (!undo.previous) {
    await client.deleteTailorDBGQLPermission(target).catch((error: unknown) => {
      if (!isNotFoundError(error)) throw error;
    });
    return;
  }
  try {
    await client.updateTailorDBGQLPermission({ ...target, permission: undo.previous });
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
    await client.createTailorDBGQLPermission({ ...target, permission: undo.previous });
  }
}

/**
 * Derive how to undo a migration's GraphQL permission changes from its snapshots. This covers a run
 * an earlier deploy wrote, which left no undo record here. SDK versions up to 2.58.0 installed the
 * permission of the last pending migration in every Pre-phase, so a permission that differs between
 * the prior checkpoint and that migration is undone too, not only one the two adjacent snapshots
 * change.
 * @param migrationSnapshots - Migration snapshots of this apply
 * @param migration - The migration to roll back
 * @param finalMigration - The last pending migration of the namespace, whose snapshot the
 * deployment ends at
 * @param recordedTables - Set only for a resumed migration: the tables whose permission this deploy
 * recorded. An earlier Pre-phase may have written the migration's tables, so a
 * resumed migration also undoes a table whose own snapshot differs from the checkpoint, and a
 * recorded table gets the checkpoint's permission even when it equals the final one.
 * @param createdTables - Tables of the prior checkpoint that this deploy created, which get the
 * checkpoint's permission even when it equals the final one
 * @returns Per table, the permission of the prior checkpoint, or none when it had none
 */
function gqlPermissionUndoFromSnapshots(
  migrationSnapshots: MigrationSnapshotCache,
  migration: PendingMigration,
  finalMigration: PendingMigration,
  recordedTables: ReadonlySet<string> | undefined,
  createdTables: ReadonlySet<string>,
): GqlPermissionUndo {
  const undo: GqlPermissionUndo = new Map();
  if (migration.number <= INITIAL_SCHEMA_NUMBER) return undo;
  const priorSnapshot = reconstructSnapshotFromMigrations(
    migration.migrationsDir,
    migration.number - 1,
  );
  if (!priorSnapshot) return undo;
  const currentTables = migrationSnapshots.load(migration).tables;
  const finalTables = migrationSnapshots.load(finalMigration).tables;
  for (const [tableName, priorTable] of Object.entries(priorSnapshot.tables)) {
    const currentTable = currentTables[tableName];
    if (!currentTable) continue;
    const finalTable = finalTables[tableName] ?? currentTable;
    const unchangedByFinal = isDeepStrictEqual(
      priorTable.permissions?.gql,
      finalTable.permissions?.gql,
    );
    const unchangedByMigration =
      recordedTables === undefined ||
      isDeepStrictEqual(priorTable.permissions?.gql, currentTable.permissions?.gql);
    const restoresCheckpoint = recordedTables?.has(tableName) || createdTables.has(tableName);
    if (unchangedByFinal && unchangedByMigration && !restoresCheckpoint) continue;
    undo.set(
      tableName,
      priorTable.permissions?.gql
        ? { previous: protoGqlPermission(priorTable.permissions.gql) }
        : {},
    );
  }
  return undo;
}

/**
 * Get the tables a migration's Pre-phase writes: the affected tables its snapshot defines.
 * A resumed migration's rollback needs these, because a table an earlier deploy already
 * wrote can match the desired schema now and never enter this deploy's attempted set.
 * @param migrationSnapshots - Migration snapshots of this apply
 * @param {PendingMigration} migration - Pending migration
 * @returns {Set<string>} Names of the tables the Pre-phase writes
 */
function getPreMigrationTargetTableNames(
  migrationSnapshots: MigrationSnapshotCache,
  migration: PendingMigration,
): Set<string> {
  const snapshotTables = migrationSnapshots.load(migration).tables;
  return new Set([...getAffectedTableNames(migration)].filter((name) => name in snapshotTables));
}
