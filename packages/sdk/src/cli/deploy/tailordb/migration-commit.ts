import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, toError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { endedDeployLock } from "#/cli/platform/deploy-lock";
import { formatNamespaceMigrationHint } from "#/cli/tailordb/migrate/hints";
import {
  getTablesDeletedAfterCheckpoint,
  includeTablesDeletedAfterCheckpoint,
} from "#/cli/tailordb/migrate/pre-migration-schema";
import {
  COMPLETED_STEPS_ON_RESUME,
  describeMigrationCheckpoint,
  fetchRemoteMigrationState,
} from "#/cli/tailordb/migrate/remote-state";
import {
  formatMigrationNumber,
  isMigrationRestricted,
  type SchemaSnapshot,
} from "#/cli/tailordb/migrate/snapshot";
import { logger } from "#/cli/ui/logger";
import { resourceTrn } from "../label";
import { removeRunResources, updateMigrationLabel } from "./migration";
import {
  namespacedTableKey,
  recordMigratedTables,
  resolveMigrationSnapshotSettings,
  RESTRICTION_EFFECT,
} from "./migration-execution";
import {
  type MigrationFlow,
  type MigrationAttempt,
  type RestorationState,
  type MigrationRunLog,
  deployCommandContext,
  tablesCreatedFromCheckpoint,
} from "./migration-flow";
import { deleteRemovedTables, clearCleanupRecord } from "./table-deletions";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";

export async function commitMigration(
  flow: MigrationFlow,
  attempt: MigrationAttempt,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<void> {
  const { client, changeSet, migrationContext, phaseSettings } = flow;
  const { migration, resumesPrePhase, runsSteps, runsMain } = attempt;
  const previousRestorationSnapshot = restoration.snapshots.get(migration.namespace);
  const previousRestorationSettings = restoration.settings.get(migration.namespace);
  const postMigrationSnapshot = flow.tracking.migrationSnapshots.load(migration);
  restoration.snapshots.set(migration.namespace, postMigrationSnapshot);
  const expectedHistoryId = flow.validation.migrationHistoryIds[migration.namespace] ?? null;
  const recordsMaintenanceMode = phaseSettings.restricted;
  const deletedTables = getTablesDeletedAfterCheckpoint(migration.diff);
  const recordsCleanup = deletedTables.size > 0;
  const capturedSettingsAreEarlierRestrictions = resumesPrePhase;
  const settleRestorationSettings = () => {
    const input = migrationContext.tailorDBInputs.find(
      (entry) => entry.namespace === migration.namespace,
    );
    if (!input) return;
    const committedSettings = resolveMigrationSnapshotSettings(
      postMigrationSnapshot,
      input,
      migrationContext.executorUsedTables,
    );
    for (const [tableName, settings] of previousRestorationSettings ?? []) {
      if (previousRestorationSnapshot?.tables[tableName]) continue;
      const restrictedByEarlierDeploy =
        (capturedSettingsAreEarlierRestrictions || isMigrationRestricted(settings)) &&
        postMigrationSnapshot.tables[tableName] !== undefined;
      if (!restrictedByEarlierDeploy) committedSettings.set(tableName, settings);
    }
    restoration.settings.set(migration.namespace, committedSettings);
  };
  if (capturedSettingsAreEarlierRestrictions) settleRestorationSettings();

  try {
    await updateMigrationLabel(
      client,
      migrationContext.workspaceId,
      migration.namespace,
      migration.number,
      expectedHistoryId ?? undefined,
      recordsMaintenanceMode,
      recordsCleanup,
      migration.number < attempt.finalMigration.number ? migration.number + 1 : undefined,
    );
  } catch (error) {
    await confirmCheckpointAfterUpdateFailure(
      flow,
      attempt,
      error,
      restoration,
      runLog,
      postMigrationSnapshot,
    );
  }

  restoration.checkpoints.set(migration.namespace, {
    number: migration.number,
    historyId: expectedHistoryId,
  });
  if (recordsMaintenanceMode) runLog.recordedNamespaces.add(migration.namespace);
  if (runsSteps || runsMain) {
    await removeRunResources(
      client,
      migrationContext.workspaceId,
      migration.namespace,
      migration.number,
    );
  }

  if (!capturedSettingsAreEarlierRestrictions) settleRestorationSettings();

  try {
    await deleteRemovedTables(
      flow.tracking,
      client,
      changeSet,
      migrationContext.workspaceId,
      migration.namespace,
      deletedTables,
    );
  } catch (error) {
    const syncHint = formatNamespaceMigrationHint({
      ...deployCommandContext(migrationContext),
      subcommand: ["sync", formatMigrationNumber(migration.number)],
      namespace: migration.namespace,
    });
    reportWarning({
      type: "migrationCleanupFailed",
      message:
        `Migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} was committed, but post-checkpoint cleanup failed.` +
        (phaseSettings.restricted ? " The leftover resources remain locked." : ""),
      context: { namespace: migration.namespace, migrationNumber: migration.number },
    });
    const failure = toError(error);
    throw withErrorDiagnostics(failure, {
      suggestion: [
        migrationContext.testAgain ??
          `Deploy again to delete the leftover tables, or run ${syncHint}.`,
        getErrorDiagnostics(failure).suggestion,
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  if (recordsCleanup)
    await clearCleanupRecord(client, migrationContext.workspaceId, migration.namespace);
  recordMigratedTables(
    phaseSettings,
    migration.namespace,
    postMigrationSnapshot,
    new Set([...attempt.attemptedTables, ...deletedTables]),
  );
}

/**
 * Read a migration's checkpoint back after its update failed, and return only when the
 * remote checkpoint shows the update was committed.
 * @param flow - Migration flow
 * @param attempt - Attempt whose checkpoint update failed
 * @param updateError - Error the checkpoint update failed with
 * @param restoration - What the tables return to, updated in place
 * @param runLog - What happened while the migrations ran, updated in place
 * @param postMigrationSnapshot - Schema state the migration produced
 */
async function confirmCheckpointAfterUpdateFailure(
  flow: MigrationFlow,
  attempt: MigrationAttempt,
  updateError: unknown,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  postMigrationSnapshot: SchemaSnapshot,
): Promise<void> {
  const { migration } = attempt;
  const expectedHistoryId = flow.validation.migrationHistoryIds[migration.namespace] ?? null;
  const fromCheckpoint = tablesCreatedFromCheckpoint(flow, migration.namespace);
  const changedTables = new Set(
    migration.diff.changes
      .map((change) => change.tableName)
      .filter((tableName) => fromCheckpoint.has(tableName)),
  );
  const keptRestricted = createdTablesKeptRestricted(
    flow,
    restoration,
    migration,
    postMigrationSnapshot,
    changedTables,
  );
  const restrictedTables = [{ namespace: migration.namespace, tables: keptRestricted }];
  const keptRestrictedNotice =
    keptRestricted.length > 0
      ? ` The tables the migration created stay restricted (${RESTRICTION_EFFECT}) until a later deploy completes: ${keptRestricted.join(", ")}.`
      : "";
  let remoteState: Awaited<ReturnType<typeof fetchRemoteMigrationState>>;
  try {
    remoteState = await fetchRemoteMigrationState(
      flow.client,
      resourceTrn(flow.migrationContext.workspaceId, "tailordb", migration.namespace),
    );
  } catch (readbackError) {
    reportWarning({
      type: "migrationCheckpointUnconfirmed",
      message:
        `Could not verify migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} after its update failed: ` +
        (readbackError instanceof Error ? readbackError.message : String(readbackError)),
      context: {
        namespace: migration.namespace,
        migrationNumber: migration.number,
        error: errorToJson(readbackError).error,
        ...(keptRestricted.length > 0 && { restrictedTables }),
      },
    });
    keepTablesRestricted(restoration, migration.namespace, changedTables);
    logger.log(
      `Leaving the post-migration schema unchanged to avoid rolling back a committed checkpoint.${keptRestrictedNotice}`,
    );
    throw updateError;
  }

  const remoteMigrationNumber = remoteState.number ?? undefined;
  const differentHistoryAtCheckpoint =
    remoteState.historyIdInvalid || remoteState.historyId !== expectedHistoryId;
  const concurrentCheckpoint = differentHistoryAtCheckpoint
    ? `${describeMigrationCheckpoint(remoteState.number)} in a different migration history`
    : remoteMigrationNumber !== undefined && remoteMigrationNumber > migration.number
      ? formatMigrationNumber(remoteMigrationNumber)
      : undefined;
  if (concurrentCheckpoint !== undefined) {
    restoration.snapshots.delete(migration.namespace);
    throw CLIError({
      code: "MIGRATION_CHECKPOINT_CONFLICT",
      message:
        `Migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} advanced concurrently to ${concurrentCheckpoint}. ` +
        "Leaving the post-migration schema unchanged and aborting this deployment.",
      cause: updateError,
    });
  }

  if (remoteMigrationNumber !== migration.number) {
    if (endedDeployLock()) {
      runLog.partial.set(migration.namespace, migration);
      throw updateError;
    }
    keepTablesRestricted(restoration, migration.namespace, changedTables);
    restoration.snapshots.set(
      migration.namespace,
      includeTablesDeletedAfterCheckpoint(postMigrationSnapshot, migration.diff),
    );
    const resumable =
      remoteState.inProgress?.kind === "steps" &&
      remoteState.inProgress.number === migration.number &&
      (remoteMigrationNumber ?? 0) === migration.number - 1;
    reportWarning({
      type: "migrationCheckpointUnconfirmed",
      message:
        `Migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} could not be confirmed after its update failed; remote remains at ${describeMigrationCheckpoint(remoteMigrationNumber)}. ` +
        `Leaving the post-migration schema unchanged to avoid rolling back a concurrent deployment.${keptRestrictedNotice} ` +
        (resumable
          ? `Deploy again to resume the migration; ${COMPLETED_STEPS_ON_RESUME}.`
          : "Repair the checkpoint before retrying."),
      context: {
        namespace: migration.namespace,
        migrationNumber: migration.number,
        remoteCheckpoint: remoteState.number,
        ...(keptRestricted.length > 0 && { restrictedTables }),
      },
    });
    throw updateError;
  }
}

/**
 * List the tables this deploy created that stay in maintenance mode when a migration's checkpoint
 * is not confirmed: the restore releases only the tables whose settings it holds, and the tables
 * the migration changed are not among them.
 * @param flow - Migration flow
 * @param restoration - What the tables return to
 * @param migration - Migration whose checkpoint is not confirmed
 * @param postMigrationSnapshot - Schema state the migration produced
 * @param changedTables - Names of the tables the migration changed
 * @returns Names of the tables, none without maintenance mode
 */
function createdTablesKeptRestricted(
  flow: MigrationFlow,
  restoration: RestorationState,
  migration: PendingMigration,
  postMigrationSnapshot: SchemaSnapshot,
  changedTables: ReadonlySet<string>,
): string[] {
  if (!flow.phaseSettings.restricted) return [];
  const { namespace } = migration;
  const restored = restoration.settings.get(namespace);
  return Object.keys(postMigrationSnapshot.tables)
    .filter(
      (tableName) =>
        (!restored?.has(tableName) || changedTables.has(tableName)) &&
        flow.tracking.processedTables.created.has(namespacedTableKey(namespace, tableName)),
    )
    .toSorted();
}

function keepTablesRestricted(
  restoration: RestorationState,
  namespace: string,
  tableNames: ReadonlySet<string>,
): void {
  const settings = restoration.settings.get(namespace);
  if (!settings) return;
  restoration.settings.set(
    namespace,
    new Map([...settings].filter(([tableName]) => !tableNames.has(tableName))),
  );
}
