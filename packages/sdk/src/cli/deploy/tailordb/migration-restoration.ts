import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, errorSuggestion, toError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning } from "#/cli/errors/warnings";
import { endedDeployLock } from "#/cli/platform/deploy-lock";
import { formatNamespaceMigrationHint } from "#/cli/tailordb/migrate/hints";
import { getTablesDeletedAfterCheckpoint } from "#/cli/tailordb/migrate/pre-migration-schema";
import {
  describeMigrationCheckpoint,
  fetchRemoteMigrationState,
  isCheckpointStillOwned,
  type ExpectedMigrationCheckpoint,
} from "#/cli/tailordb/migrate/remote-state";
import { usesStepRunner } from "#/cli/tailordb/migrate/script-form";
import {
  formatMigrationNumber,
  isMigrationRestricted,
  type SchemaSnapshot,
} from "#/cli/tailordb/migrate/snapshot";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { resourceTrn } from "../label";
import { reportDeployProgress } from "../progress";
import { clearMaintenanceModeRecord, recordMigrationPrePhase } from "./migration";
import {
  restoreMigrationRestrictions,
  type MigrationSnapshotCache,
  readUnrestoredTables,
  RESTRICTION_EFFECT,
  warnTablesLeftRestricted,
  type MigrationRestrictionState,
  type RestrictedTables,
} from "./migration-execution";
import {
  type MigrationFailure,
  type MigrationFlow,
  type RestorationState,
  type MigrationRunLog,
  deployCommandContext,
  migrationWithEarlierPrePhase,
} from "./migration-flow";
import type { OperatorClient } from "#/cli/platform/client";
import type { HeldDeployLock } from "#/cli/platform/deploy-lock";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";
import type { MaintenanceReport } from "./migration-timing";
import type { TableDeletion } from "./table-deletions";

const ROLLBACK_LEFTOVER_RECOVERY =
  "Deploy again to run the migration again: a table left with the migration's pre-migration schema does not stop it. If that deploy stops with remote schema drift on these tables, check them in the workspace and delete or repair them by hand.";

interface MigrationOutcome {
  failure: MigrationFailure | undefined;
  /** Errors to report alongside the failure. */
  restorationFailures: Record<string, Error>;
}

/**
 * Skip restoring each namespace whose checkpoint is no longer the one this deploy
 * expects, or could not be read. Once the deploy lock ended, only the failure is settled.
 * @param flow - Migration flow
 * @param restoration - What the tables return to, updated in place
 * @param runLog - What happened while the migrations ran
 * @param runFailure - How the migrations failed, if they did
 * @returns The deploy's failure, and the skipped restorations to report alongside it
 */
export async function verifyRestorationCheckpoints(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  runFailure: MigrationFailure | undefined,
): Promise<MigrationOutcome> {
  const lock = endedDeployLock();
  if (lock) {
    return { failure: runFailure ?? { error: lock.signal.reason }, restorationFailures: {} };
  }
  let failure = runFailure;
  const restorationFailures: Record<string, Error> = {};
  for (const [namespaceName, expectedCheckpoint] of restoration.checkpoints) {
    const skipped = await checkRestorationCheckpoint(
      flow,
      restoration,
      runLog,
      namespaceName,
      expectedCheckpoint,
    );
    if (!skipped) continue;
    const { error } = skipped;
    if (failure) {
      reportWarning({
        type: "migrationRestorationSkipped",
        message: error.message,
        suggestion: error.suggestion,
        context: { code: error.code, ...skipped.context },
      });
      logger.log("The original migration error is reported below.");
      restorationFailures[`restorationSkipped:${namespaceName}`] = error;
    } else {
      failure = { error };
    }
  }
  return { failure, restorationFailures };
}

async function checkRestorationCheckpoint(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  namespaceName: string,
  expectedCheckpoint: ExpectedMigrationCheckpoint,
): Promise<SkippedRestoration | undefined> {
  const { restricted } = flow.phaseSettings;
  const { testAgain } = flow.migrationContext;
  const statusHint = formatNamespaceMigrationHint({
    ...deployCommandContext(flow.migrationContext),
    subcommand: ["status"],
    namespace: namespaceName,
  });
  let remoteState: Awaited<ReturnType<typeof fetchRemoteMigrationState>>;
  try {
    remoteState = await fetchRemoteMigrationState(
      flow.client,
      resourceTrn(flow.migrationContext.workspaceId, "tailordb", namespaceName),
    );
  } catch (checkpointReadError) {
    const tables = skipRestoration(flow, restoration, runLog, namespaceName);
    const context = {
      namespace: namespaceName,
      expectedCheckpoint: expectedCheckpoint.number,
      tables,
    };
    const error = CLIError({
      code: "MIGRATION_CHECKPOINT_UNVERIFIED",
      message:
        `Could not verify ownership of migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} before restoring table settings. ` +
        "Skipping restoration for this namespace and aborting this deployment. " +
        `Reason: ${checkpointReadError instanceof Error ? checkpointReadError.message : String(checkpointReadError)}`,
      suggestion:
        describeSkippedRestoration("The", restricted, namespaceName, tables) +
        (testAgain ??
          `Run ${statusHint} to check the checkpoint, restore connectivity if it fails, then deploy again.`),
      context,
    });
    return { error, context };
  }
  if (isCheckpointStillOwned(remoteState, expectedCheckpoint)) return undefined;

  const tables = skipRestoration(flow, restoration, runLog, namespaceName);
  const context = {
    namespace: namespaceName,
    expectedCheckpoint: expectedCheckpoint.number,
    remoteCheckpoint: remoteState.number,
    tables,
  };
  const error = CLIError({
    code: "MIGRATION_CHECKPOINT_CONFLICT",
    message:
      `Migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} advanced concurrently to ${describeMigrationCheckpoint(remoteState.number)}. ` +
      "Skipping restoration for this namespace and aborting this deployment.",
    suggestion:
      describeSkippedRestoration(
        "Another deploy changed the checkpoint, so the",
        restricted,
        namespaceName,
        tables,
      ) +
      (testAgain ??
        `Wait for the other deploy to finish, run ${statusHint} to see the checkpoint and any migration in progress, then check the tables before deploying again.`),
    context,
  });
  return { error, context };
}

/** A namespace whose table settings a deploy left as they were, and the warning facts about it. */
interface SkippedRestoration {
  error: CLIError;
  context: Omit<CLIWarning<"migrationRestorationSkipped">["context"], "code">;
}

function skipRestoration(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  namespaceName: string,
): string[] {
  const tables = skippedRestorationTables(
    namespaceName,
    restoration.snapshots,
    restoration.settings,
    restrictionHistoryOf(flow, runLog, namespaceName),
  );
  restoration.snapshots.delete(namespaceName);
  restoration.skipped.add(namespaceName);
  return tables;
}

function describeSkippedRestoration(
  lead: string,
  restricted: boolean,
  namespaceName: string,
  tables: readonly string[],
): string {
  return (
    (restricted
      ? `${lead} tables of namespace '${namespaceName}' keep the restrictions this deploy set (${RESTRICTION_EFFECT}). `
      : `${lead} table settings of namespace '${namespaceName}' are left unchanged. `) +
    (tables.length > 0 ? `Restricted tables: ${tables.join(", ")}. ` : "")
  );
}

interface RestrictionHistory {
  maintenanceMode: boolean;
  /** Settings captured before any restriction was applied. */
  captured: MigrationRestrictionState;
  /** Tables that migration phases rewrote, which also disables their read. */
  touched: ReadonlySet<string>;
  /** Whether an earlier deploy left this namespace's migration in progress or in its Pre-phase, so its captured settings are already restricted. */
  resumed: boolean;
}

function restrictionHistoryOf(
  flow: MigrationFlow,
  runLog: MigrationRunLog,
  namespace: string,
): RestrictionHistory {
  return {
    maintenanceMode: flow.phaseSettings.restricted,
    captured: flow.settingsBeforeMaintenanceMode,
    resumed: migrationWithEarlierPrePhase(flow.validation, namespace) !== undefined,
    touched: new Set(
      runLog.touchedTables.flatMap((entry) =>
        entry.namespace === namespace ? [...entry.tables] : [],
      ),
    ),
  };
}

function restrictedByDeploy(
  namespaceName: string,
  tableNames: Iterable<string>,
  history: RestrictionHistory,
): string[] {
  if (!history.maintenanceMode) return [];
  return [...new Set(tableNames)]
    .filter((tableName) => {
      const captured = history.captured.get(namespaceName)?.get(tableName);
      return history.resumed || !isMigrationRestricted(captured) || history.touched.has(tableName);
    })
    .toSorted();
}

function skippedRestorationTables(
  namespaceName: string,
  restorationSnapshots: ReadonlyMap<string, SchemaSnapshot>,
  restorationSettings: MigrationRestrictionState,
  history: RestrictionHistory,
): string[] {
  return restrictedByDeploy(
    namespaceName,
    [
      ...Object.keys(restorationSnapshots.get(namespaceName)?.tables ?? {}),
      ...(restorationSettings.get(namespaceName)?.keys() ?? []),
    ],
    history,
  );
}

export function keepPartialMigrationsRestricted(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): void {
  const { pendingMigrations, inProgressMigrations } = flow.validation;
  for (const migration of pendingMigrations) {
    const resumed = inProgressMigrations[migration.namespace]?.number === migration.number;
    if (resumed && !runLog.reached.has(migration)) {
      runLog.partial.set(migration.namespace, migration);
    }
  }
  for (const [namespaceName, migration] of runLog.partial) {
    const tables = keepMigrationTablesRestricted(
      flow.tracking.migrationSnapshots,
      namespaceName,
      migration,
      restoration.snapshots,
      restoration.settings,
      restrictionHistoryOf(flow, runLog, namespaceName),
    );
    warnTablesLeftRestricted(
      {
        type: "migrationPartiallyApplied",
        message: `Migration ${namespaceName}/${formatMigrationNumber(migration.number)} is partially applied.`,
        context: { namespace: namespaceName, migrationNumber: migration.number },
      },
      [{ namespace: namespaceName, tables }],
      { recovery: flow.migrationContext.testAgain ?? partialMigrationRecovery(flow, migration) },
    );
  }
}

function partialMigrationRecovery(
  flow: MigrationFlow,
  migration: PendingMigration,
): string | undefined {
  const resumed =
    flow.validation.inProgressMigrations[migration.namespace]?.number === migration.number;
  const needsSettling = migration.hasScript && !usesStepRunner(migration.scriptForm, resumed);
  if (!needsSettling) return undefined;
  const statusHint = formatNamespaceMigrationHint({
    ...deployCommandContext(flow.migrationContext),
    subcommand: ["status"],
    namespace: migration.namespace,
  });
  return (
    `Run ${statusHint}, and settle the migration with one of the commands it lists when it shows it in progress. ` +
    (flow.phaseSettings.restricted
      ? "Then deploy again: once it finishes, the deploy writes the tables' configured settings back."
      : "Then deploy again.")
  );
}

/**
 * Leave a partially applied migration's tables in their Pre-phase shape and
 * restricted, restoring only the namespace's tables the migration never touched.
 * @param migrationSnapshots - Migration snapshots of this apply
 * @param namespaceName - Namespace of the partially applied migration
 * @param migration - The partially applied migration
 * @param restorationSnapshots - Snapshots to restore, updated in place
 * @param restorationSettings - Settings to restore, updated in place
 * @param history - What was captured and rewritten while restricting
 * @returns Names of the tables left restricted
 */
function keepMigrationTablesRestricted(
  migrationSnapshots: MigrationSnapshotCache,
  namespaceName: string,
  migration: PendingMigration,
  restorationSnapshots: Map<string, SchemaSnapshot>,
  restorationSettings: MigrationRestrictionState,
  history: RestrictionHistory,
): string[] {
  const committed = restorationSnapshots.get(namespaceName);
  const migrationTables = new Set([
    ...Object.keys(committed?.tables ?? {}),
    ...Object.keys(migrationSnapshots.load(migration).tables),
    ...getTablesDeletedAfterCheckpoint(migration.diff),
  ]);
  if (!committed) return restrictedByDeploy(namespaceName, migrationTables, history);
  restorationSnapshots.set(namespaceName, { ...committed, tables: {} });
  restorationSettings.set(
    namespaceName,
    new Map(
      [...(restorationSettings.get(namespaceName) ?? [])].filter(
        ([tableName]) => !migrationTables.has(tableName),
      ),
    ),
  );
  return restrictedByDeploy(namespaceName, migrationTables, history);
}

export async function restoreAfterMigrations(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  outcome: MigrationOutcome,
): Promise<readonly RestrictedTables[]> {
  try {
    await restoreTables(flow, restoration, runLog, flow.client);
    return [];
  } catch (restorationError) {
    const lock = endedDeployLock();
    const left =
      lock && flow.phaseSettings.restricted
        ? await restoreAfterLockEnded(flow, restoration, runLog, lock)
        : [];
    if (!outcome.failure) throw restorationError;
    if (lock) return left;
    const unrestored = readUnrestoredTables(restorationError);
    if (flow.phaseSettings.restricted) {
      warnTablesLeftRestricted(
        {
          type: "migrationRestorationFailed",
          message: "Could not restore every TailorDB table after the migration failed.",
          context: {},
        },
        unrestored,
        {
          recovery: flow.migrationContext.testAgain,
          namesUnknown: unrestored.every((entry) => entry.tables.length === 0),
          cause: restorationError,
        },
      );
    } else {
      reportWarning({
        type: "migrationRestorationFailed",
        message: `Could not restore every TailorDB table after the migration failed: ${toError(restorationError).message}`,
        context: { error: errorToJson(restorationError).error },
      });
    }
    logger.log("The original migration error is reported below.");
    if (restorationError instanceof Error) {
      outcome.restorationFailures.restoration = restorationError;
    }
    return unrestored;
  }
}

export async function releaseHeldMaintenanceMode(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  releaseClient: OperatorClient,
): Promise<MaintenanceReport | undefined> {
  try {
    endedDeployLock()?.signal.throwIfAborted();
    return await releaseOwnedMaintenanceMode(flow, restoration, runLog, releaseClient);
  } catch (error) {
    const lock = endedDeployLock();
    if (!lock) throw error;
    await restoreAfterLockEnded(flow, restoration, runLog, lock);
    return undefined;
  }
}

async function releaseOwnedMaintenanceMode(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  releaseClient: OperatorClient,
): Promise<MaintenanceReport | undefined> {
  flow.timeline?.enter("restore");
  const { testAgain, workspaceId } = flow.migrationContext;
  const suggestionFor = (namespaceName: string): string | undefined => {
    if (!testAgain) return undefined;
    const tables = skippedRestorationTables(
      namespaceName,
      restoration.snapshots,
      restoration.settings,
      restrictionHistoryOf(flow, runLog, namespaceName),
    );
    return (
      describeSkippedRestoration("The", flow.phaseSettings.restricted, namespaceName, tables) +
      testAgain
    );
  };
  const unowned = await findUnownedMigrationCheckpoints(
    releaseClient,
    workspaceId,
    restoration.checkpoints,
    "Leaving its table settings unchanged.",
    suggestionFor,
  );
  for (const namespaceName of unowned.keys()) restoration.snapshots.delete(namespaceName);
  const [ownership] = unowned.values();
  for (const [namespaceName, { error, remoteCheckpoint }] of [...unowned].slice(1)) {
    reportWarning({
      type: "migrationRestorationSkipped",
      message: error.message,
      suggestion: error.suggestion,
      context: {
        code: error.code,
        namespace: namespaceName,
        expectedCheckpoint: restoration.checkpoints.get(namespaceName)?.number,
        remoteCheckpoint,
      },
    });
  }
  try {
    await restoreTables(flow, restoration, runLog, releaseClient);
  } catch (restorationError) {
    if (!ownership) throw restorationError;
    reportWarning({
      type: "migrationRestorationFailed",
      message: `Could not restore every TailorDB table: ${toError(restorationError).message}`,
      suggestion: testAgain && errorSuggestion(toError(restorationError)),
      context: { error: errorToJson(restorationError).error },
    });
  }
  if (ownership) throw ownership.error;
  return finishMaintenance(flow);
}

/** A namespace whose checkpoint this deploy no longer owns, and the checkpoint it found there. */
interface UnownedCheckpoint {
  error: CLIError;
  remoteCheckpoint?: number | null | undefined;
}

/**
 * Find the namespaces whose migration checkpoint no longer matches the one
 * this deploy expects, so their table settings are not restored over a
 * concurrent deploy's.
 * @param client - Operator client instance
 * @param workspaceId - Target workspace ID
 * @param expectedCheckpoints - Checkpoint this deploy expects in each namespace
 * @param outcome - What the deploy does about such a namespace, stated after what failed in its error
 * @param suggestionFor - Suggestion of a namespace's error, if any
 * @returns The error to report, and the checkpoint found, for each namespace whose checkpoint changed or could not be read
 */
async function findUnownedMigrationCheckpoints(
  client: OperatorClient,
  workspaceId: string,
  expectedCheckpoints: ReadonlyMap<string, ExpectedMigrationCheckpoint>,
  outcome: string,
  suggestionFor: (namespaceName: string) => string | undefined,
): Promise<Map<string, UnownedCheckpoint>> {
  const unowned = new Map<string, UnownedCheckpoint>();
  for (const [namespaceName, expectedCheckpoint] of expectedCheckpoints) {
    try {
      const remoteState = await fetchRemoteMigrationState(
        client,
        resourceTrn(workspaceId, "tailordb", namespaceName),
      );
      if (isCheckpointStillOwned(remoteState, expectedCheckpoint)) continue;

      unowned.set(namespaceName, {
        error: CLIError({
          code: "MIGRATION_CHECKPOINT_CONFLICT",
          message: `Migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} advanced concurrently to ${describeMigrationCheckpoint(remoteState.number)}. ${outcome}`,
          suggestion: suggestionFor(namespaceName),
        }),
        remoteCheckpoint: remoteState.number,
      });
    } catch (checkpointReadError) {
      unowned.set(namespaceName, {
        error: CLIError({
          code: "MIGRATION_CHECKPOINT_UNVERIFIED",
          message:
            `Could not verify ownership of migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} before restoring table settings. ` +
            `${outcome} Reason: ${checkpointReadError instanceof Error ? checkpointReadError.message : String(checkpointReadError)}`,
          suggestion: suggestionFor(namespaceName),
        }),
      });
    }
  }
  return unowned;
}

/**
 * After the deploy lock ended, take it back once to lift the maintenance mode of the namespaces
 * where this deploy completed a migration and left none partway, and that still record its
 * checkpoint and maintenance mode. Warns about the other tables, which stay restricted.
 * @param flow - Migration flow
 * @param restoration - What the tables return to, updated in place
 * @param runLog - What happened while the migrations ran
 * @param lock - The ended lock
 * @returns The tables that stay restricted
 */
async function restoreAfterLockEnded(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  lock: HeldDeployLock,
): Promise<readonly RestrictedTables[]> {
  const unrestored: RestrictedTables[] = [];
  const leaveRestricted = (namespace: string): void => {
    if (!restoration.snapshots.has(namespace)) return;
    const tables = skipRestoration(flow, restoration, runLog, namespace);
    if (!runLog.partial.has(namespace)) unrestored.push({ namespace, tables });
  };
  for (const namespace of restoration.checkpoints.keys()) {
    if (runLog.recordedNamespaces.has(namespace) && !runLog.partial.has(namespace)) continue;
    leaveRestricted(namespace);
    restoration.checkpoints.delete(namespace);
  }

  const waiting = new Set(restoration.snapshots.keys());
  let cause: unknown = lock.signal.reason;
  if (waiting.size > 0) {
    try {
      const outcome = await lock.takeBack(async () => {
        await verifyRestorationCheckpoints(flow, restoration, runLog, { error: cause });
        await skipNamespacesChangedElsewhere(flow, restoration, leaveRestricted);
        await restoreTables(flow, restoration, runLog, flow.client);
        waiting.clear();
        if (restoration.snapshots.size > 0) finishMaintenance(flow, restoration.snapshots.keys());
      });
      if (!outcome.taken) cause = outcome.error;
    } catch (error) {
      cause = error;
      const named = readUnrestoredTables(error);
      if (named.length > 0) waiting.clear();
      unrestored.push(...named);
    }
    for (const namespace of waiting) leaveRestricted(namespace);
  }
  if (unrestored.length > 0) {
    warnTablesLeftRestricted(
      {
        type: "migrationRestorationFailed",
        message: "The deploy stopped before it could end maintenance mode.",
        context: {},
      },
      unrestored,
      { recovery: flow.migrationContext.testAgain, namesUnknown: true, cause },
    );
  }
  return unrestored;
}

async function skipNamespacesChangedElsewhere(
  flow: MigrationFlow,
  restoration: RestorationState,
  leaveRestricted: (namespace: string) => void,
): Promise<void> {
  for (const namespace of restoration.snapshots.keys()) {
    const { maintenanceModeCheckpoint, inProgress, inProgressInvalid } =
      await fetchRemoteMigrationState(
        flow.client,
        resourceTrn(flow.migrationContext.workspaceId, "tailordb", namespace),
      );
    const stillOwn =
      maintenanceModeCheckpoint === restoration.checkpoints.get(namespace)?.number &&
      inProgress === null &&
      !inProgressInvalid;
    if (stillOwn) continue;
    if (maintenanceModeCheckpoint === null) restoration.snapshots.delete(namespace);
    else leaveRestricted(namespace);
  }
}

async function restoreTables(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  restoreClient: OperatorClient,
): Promise<void> {
  const { migrationContext } = flow;
  await restoreMigrationRestrictions(
    restoreClient,
    restoration.snapshots,
    restoration.settings,
    migrationContext.tailorDBInputs,
    migrationContext.executorUsedTables,
    migrationContext.workspaceId,
    flow.phaseSettings.restricted,
    restoration.liveTables,
    migrationContext.testAgain,
  );
  flow.timeline?.finish();
  const namespacesWithRecords = new Set([
    ...runLog.recordedNamespaces,
    ...Object.keys(flow.validation.maintenanceModeCheckpoints),
  ]);
  for (const namespaceName of namespacesWithRecords) {
    if (!restoration.snapshots.has(namespaceName)) continue;
    if (endedDeployLock() && runLog.partial.has(namespaceName)) continue;
    await clearRecordAfterRelease(restoreClient, migrationContext.workspaceId, namespaceName);
  }
}

export async function clearRecordAfterRelease(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
): Promise<void> {
  try {
    await clearMaintenanceModeRecord(client, workspaceId, namespaceName);
  } catch (error) {
    reportWarning({
      type: "migrationRecordNotRemoved",
      message: `Namespace '${namespaceName}' left maintenance mode, but its record could not be removed: ${toError(error).message}`,
      suggestion: "A later deploy removes it.",
      context: {
        namespace: namespaceName,
        record: "maintenanceMode",
        error: errorToJson(error).error,
      },
    });
  }
}

/**
 * Record that no migration is started after a failed deploy, in the namespaces whose tables are
 * back at a checkpoint. The record stays as it is where a pre-migration change may remain, so the next deploy runs
 * the migration again instead of reporting drift.
 * @param flow - Migration flow
 * @param restoration - What the tables returned to
 * @param runLog - What the migrations left behind
 * @param unrestored - Tables the restore could not lift
 */
export async function settlePrePhaseRecords(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  unrestored: readonly RestrictedTables[],
): Promise<void> {
  const unsettled = new Set([
    ...runLog.partial.keys(),
    ...unrestored.map((entry) => entry.namespace),
    ...runLog.unrolledBack
      .filter(({ tables, permissions }) => tables.length > 0 || permissions.length > 0)
      .map(({ migration }) => migration.namespace),
  ]);
  for (const namespace of restoration.snapshots.keys()) {
    if (unsettled.has(namespace)) continue;
    try {
      await recordMigrationPrePhase(
        flow.client,
        flow.migrationContext.workspaceId,
        namespace,
        restoration.checkpoints.get(namespace)?.number ?? 0,
      );
    } catch (error) {
      reportWarning({
        type: "migrationRecordNotRemoved",
        message: `The tables of namespace '${namespace}' returned to the migration checkpoint, but the record of the migration this deploy started could not be reset: ${toError(error).message}`,
        suggestion: "A later deploy updates it.",
        context: { namespace, record: "startedMigration", error: errorToJson(error).error },
      });
    }
  }
}

export function warnIncompleteRollbacks(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  unrestored: readonly RestrictedTables[],
): void {
  const recovery = flow.migrationContext.testAgain ?? ROLLBACK_LEFTOVER_RECOVERY;
  for (const { migration, tables, permissions } of runLog.unrolledBack) {
    const failedRestoration = unrestored.find((entry) => entry.namespace === migration.namespace);
    const lifted = new Set(
      restoration.skipped.has(migration.namespace) || failedRestoration?.tables.length === 0
        ? []
        : [
            ...Object.keys(restoration.snapshots.get(migration.namespace)?.tables ?? {}),
            ...(restoration.settings.get(migration.namespace)?.keys() ?? []),
          ].filter((tableName) => !failedRestoration?.tables.includes(tableName)),
    );
    // Restoration writes table definitions but not GraphQL permissions, so a failed
    // permission undo stays unreverted even for a table restoration lifted.
    const warningContext = { namespace: migration.namespace, migrationNumber: migration.number };
    if (permissions.length > 0) {
      reportWarning({
        type: "migrationRollbackIncomplete",
        message: `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} was not rolled back completely. GraphQL permissions needing manual repair in namespace '${migration.namespace}': ${permissions.join(", ")}.`,
        suggestion:
          "Check the GraphQL permission of these tables in the workspace and set it back by hand.",
        context: { ...warningContext, permissions },
      });
    }
    const remaining = tables.filter((tableName) => !lifted.has(tableName));
    if (remaining.length === 0) continue;
    if (!flow.phaseSettings.restricted) {
      reportWarning({
        type: "migrationRollbackIncomplete",
        message: `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} was not rolled back completely. Tables needing manual repair in namespace '${migration.namespace}': ${remaining.join(", ")}.`,
        suggestion: recovery,
        context: { ...warningContext, tables: remaining },
      });
      continue;
    }
    warnTablesLeftRestricted(
      {
        type: "migrationRollbackIncomplete",
        message: `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} was not rolled back completely.`,
        context: warningContext,
      },
      [{ namespace: migration.namespace, tables: remaining }],
      { recovery },
    );
  }
}

export function finishMaintenance(
  flow: MigrationFlow,
  namespaces: Iterable<string> = flow.migratingNamespaces,
): MaintenanceReport | undefined {
  if (!flow.timeline) return undefined;
  const report = flow.timeline.report([...namespaces]);
  reportDeployProgress({ type: "maintenanceModeEnded", report });
  return report;
}

/**
 * Keep a deleted table out of the restore, which a held release runs after the deletion.
 * @param restoration - What the tables return to, updated in place
 * @param del - Deletion of the table
 */
export function excludeFromRestoration(restoration: RestorationState, del: TableDeletion): void {
  const namespaceName = assertDefined(
    del.request.namespaceName,
    "every planned table deletion names its namespace",
  );
  const settings = restoration.settings.get(namespaceName);
  if (!settings?.has(del.name)) return;
  restoration.settings.set(
    namespaceName,
    new Map([...settings].filter(([tableName]) => tableName !== del.name)),
  );
}
