import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import * as path from "pathe";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError, toError } from "#/cli/errors/errors";
import { fetchAllTolerant, type OperatorClient } from "#/cli/platform/client";
import { resolveStaticWebsiteUrlsInEnv } from "#/cli/services/static-website-urls";
import {
  getNamespacesWithMigrations,
  type NamespaceWithMigrations,
} from "#/cli/tailordb/migrate/config";
import { captureMigrationFileState } from "#/cli/tailordb/migrate/file-state";
import {
  formatMigrationGenerateHint,
  formatNamespaceMigrationHint,
  migrationCommandContext,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import {
  getTablesDeletedAfterCheckpoint,
  includeTablesDeletedAfterCheckpoint,
} from "#/cli/tailordb/migrate/pre-migration-schema";
import {
  COMPLETED_STEPS_ON_RESUME,
  describeMigrationCheckpoint,
  fetchRemoteMigrationState,
  isCheckpointStillOwned,
  type ExpectedMigrationCheckpoint,
} from "#/cli/tailordb/migrate/remote-state";
import { locateRemoteCheckpoint } from "#/cli/tailordb/migrate/schema-checks";
import { usesStepRunner } from "#/cli/tailordb/migrate/script-form";
import {
  reconstructSnapshotFromMigrations,
  formatMigrationNumber,
  getLatestMigrationNumber,
  getMigrationFiles,
  isMigrationRestricted,
  type SchemaSnapshot,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import { generateTailorDBTypeManifestFromSnapshot } from "#/cli/tailordb/migrate/snapshot-manifest";
import {
  handleOptionalToRequiredError,
  isRequiredFieldNullValuesError,
} from "#/cli/tailordb/migrate/types";
import { withSpan } from "#/cli/telemetry/index";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import { isRequestUnchanged } from "../compare";
import { resourceTrn, writeLabelRefreshes, writeMetadataLabels } from "../label";
import { tailordbTypeComparison } from "./compare";
import {
  clearMaintenanceModeRecord,
  clearMigrationCleanupRecord,
  clearMigrationInProgress,
  executeMigrations,
  isMigrationOutcomeUnknown,
  isMigrationPartiallyApplied,
  isMigrationRunEnded,
  isMigrationStartRefused,
  isRollbackSkippedWithRecord,
  removeRunResources,
  resolveMigrationMachineUsers,
  rolledBackError,
  rollbackSkippedError,
  updateMigrationLabel,
  type MigrationContext,
  type MigrationMachineUsers,
} from "./migration";
import {
  applyMigrationRestrictions,
  acceptsMigrationWrites,
  awaitAllSettledOrThrow,
  captureMigrationRestrictionState,
  createApplyTracking,
  type ApplyTracking,
  type DeletedResources,
  deletePlannedTables,
  deleteRemovedTables,
  executeSingleMigrationPostPhase,
  createSnapshotGqlPermission,
  executeSingleMigrationPrePhase,
  generateMigrationPhaseManifest,
  type GqlPermissionUndo,
  restoreMigrationRestrictions,
  getPreMigrationTargetTableNames,
  gqlPermissionUndoFromSnapshots,
  type MigrationSnapshotCache,
  namespacedTableKey,
  releaseRecordedMaintenanceMode,
  type MigrationPhaseSettings,
  readUnrestoredTables,
  ROLLBACK_LEFTOVER_RECOVERY,
  RESTRICTION_EFFECT,
  resolveMigrationSnapshotSettings,
  rollbackSingleMigrationAfterFailure,
  type RollbackLeftovers,
  warnTablesLeftRestricted,
  type MigrationRestrictionState,
  type RestrictedTables,
} from "./migration-execution";
import {
  assertMigrationSkipSteps,
  formatMigrationSkipSteps,
  selectSkipStepsOfNamespaces,
} from "./migration-skip-steps";
import {
  formatMaintenanceSummary,
  MaintenanceTimeline,
  type MaintenanceReport,
} from "./migration-timing";
import {
  migrationFileStatesEqual,
  validateAndDetectMigrations,
  type ValidateAndDetectResult,
} from "./migration-validation";
import {
  isRecreated,
  type NamespacedEntry,
  plansTable,
  type planTailorDB,
  recreatedTablesOf,
  type TailorDBChangeSet,
  type TailorDBPlanResult,
} from "./plan";
import type { MigrationRunKind, PendingMigration } from "#/cli/tailordb/migrate/types";
import type { ApplyPhase } from "../types";

function deployCommandContext(context: TailorDBPlanResult["context"]): MigrationCommandContext {
  return migrationCommandContext({
    workspaceId: context.workspaceId,
    profile: context.migrationRecoveryProfile,
    configPath: context.config.path,
  });
}

/**
 * Reconcile each namespace's migration checkpoint and history ID to
 * the working tree after a create-update apply.
 *
 * This records the initial baseline (`0000`), which is deployed via the normal
 * flow and never bumps the label itself. A checkpoint that is not in the local
 * migration history is left unchanged, so a deploy never moves it back.
 * Namespaces without a baseline are skipped so no phantom label is written.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespacesWithMigrations - Namespaces that have migration directories configured
 * @param migrationHistoryIds - Migration history ID captured during preflight for each namespace
 * @param commandContext - Config and workspace selection of the deploy, kept in the suggested commands
 */
async function reconcileMigrationLabels(
  client: OperatorClient,
  workspaceId: string,
  namespacesWithMigrations: NamespaceWithMigrations[],
  migrationHistoryIds: Readonly<Record<string, string | null>>,
  commandContext: MigrationCommandContext,
): Promise<void> {
  for (const { namespace, migrationsDir } of namespacesWithMigrations) {
    if (getMigrationFiles(migrationsDir).length === 0) {
      continue;
    }
    const targetVersion = getLatestMigrationNumber(migrationsDir);
    const historyId = migrationHistoryIds[namespace] ?? null;
    const remoteState = await fetchRemoteMigrationState(
      client,
      resourceTrn(workspaceId, "tailordb", namespace),
    ).catch(() => null);
    const currentVersion = remoteState?.number ?? null;
    if (remoteState && currentVersion === targetVersion && remoteState.historyId === historyId) {
      continue;
    }
    if (
      remoteState &&
      locateRemoteCheckpoint(
        remoteState,
        migrationsDir,
        reconstructSnapshotFromMigrations(migrationsDir, 0)?.rebaseline,
      ).kind === "outside"
    ) {
      logger.warn(
        `Migration checkpoint of namespace ${namespace} is ${describeMigrationCheckpoint(currentVersion)}, which is not in the local migration history, so it was left unchanged. ` +
          `Run ${formatNamespaceMigrationHint({ ...commandContext, subcommand: ["status"], namespace })} to compare.`,
      );
      continue;
    }
    await updateMigrationLabel(
      client,
      workspaceId,
      namespace,
      targetVersion,
      historyId ?? undefined,
    );
    if (remoteState) {
      logger.info(
        `Migration label for namespace ${namespace} reconciled: ${describeMigrationCheckpoint(currentVersion)} → ${formatMigrationNumber(targetVersion)}.`,
      );
    } else {
      logger.info(
        `Migration label for namespace ${namespace} reconciled to ${formatMigrationNumber(targetVersion)}.`,
      );
    }
  }
}

/**
 * Build migration execution context for script-based migrations.
 * @param client - Operator client instance
 * @param migrationContext - Planned TailorDB context
 * @param machineUsers - Machine user that runs the scripts of each namespace
 * @param maintenanceMode - Whether the migrating namespaces are in maintenance mode
 * @param migrationHistoryIds - Migration history ID captured during preflight for each namespace
 * @returns Migration context for script execution
 */
async function buildMigrationContextForScripts(
  client: OperatorClient,
  migrationContext: Awaited<ReturnType<typeof planTailorDB>>["context"],
  machineUsers: MigrationMachineUsers,
  maintenanceMode: boolean,
  migrationHistoryIds: Readonly<Record<string, string | null>>,
): Promise<MigrationContext> {
  // TailorDB apply always runs after staticWebsite apply in the same pass, so a
  // site this deploy just created already exists here even though `env` was
  // resolved earlier, at build time, before that site existed.
  const env = await resolveStaticWebsiteUrlsInEnv(
    client,
    migrationContext.workspaceId,
    migrationContext.application.env,
  );

  return {
    client,
    workspaceId: migrationContext.workspaceId,
    invokerByNamespace: machineUsers.byNamespace,
    env,
    configPath: migrationContext.config.path,
    ...(migrationContext.migrationRecoveryProfile
      ? { migrationRecoveryProfile: migrationContext.migrationRecoveryProfile }
      : {}),
    owner: migrationContext.owner,
    maintenanceMode,
    skipSteps: migrationContext.migrationSkipSteps,
    migrationHistoryIds,
  };
}

type MigrationRef = Pick<PendingMigration, "namespace" | "number">;

function assertPendingMigrationsUnchanged(
  planned: readonly MigrationRef[],
  current: readonly MigrationRef[],
): void {
  const labelOf = (migration: MigrationRef) =>
    `${migration.namespace}/${formatMigrationNumber(migration.number)}`;
  const plannedLabels = planned.map(labelOf);
  const currentLabels = current.map(labelOf);
  if (
    plannedLabels.length === currentLabels.length &&
    plannedLabels.every((label, index) => label === currentLabels[index])
  ) {
    return;
  }
  const refs = (migrations: readonly MigrationRef[]) =>
    migrations.map(({ namespace, number }) => ({ namespace, migrationNumber: number }));
  throw CLIError({
    code: "DEPLOY_PLAN_STALE",
    message: `Pending migrations changed after deployment planning because the remote migration checkpoint moved (planned: ${plannedLabels.join(", ") || "none"}; now: ${currentLabels.join(", ") || "none"}).`,
    suggestion: "Run the deployment again to review the pending migrations.",
    context: { plannedPendingMigrations: refs(planned), pendingMigrations: refs(current) },
  });
}

interface TailorDBMigrationState extends ValidateAndDetectResult {
  /** Machine user that runs the scripts of each namespace, or undefined when no script runs. */
  migrationMachineUsers: MigrationMachineUsers | undefined;
}

async function validateTailorDBMigrationState(
  client: OperatorClient,
  result: TailorDBPlanResult,
): Promise<TailorDBMigrationState> {
  const { context } = result;
  if (context.migrationTestBaselines) {
    const currentMigrationFileState = captureMigrationFileState(
      getNamespacesWithMigrations(context.config, path.dirname(context.config.path)),
    );
    if (!migrationFileStatesEqual(context.migrationFileState, currentMigrationFileState)) {
      throw CLIError({
        code: "DEPLOY_PLAN_STALE",
        message: "Migration files changed after deployment planning.",
        suggestion: "Run the migration test again to create a fresh plan.",
      });
    }
    return {
      pendingMigrations: [],
      checkpointRepairs: [],
      namespacesWithMigrations: [],
      migrationFileState: currentMigrationFileState,
      migrationHistoryIds: {},
      checkpoints: new Map(),
      inProgressMigrations: {},
      staleInProgress: [],
      maintenanceModeCheckpoints: {},
      unfinishedRemovals: new Map(),
      interruptedMigrations: {},
      migrationMachineUsers: undefined,
    };
  }
  const typesByNamespace = new Map<string, Record<string, TailorDBSnapshotType>>();
  for (const tailordb of context.tailorDBInputs) {
    typesByNamespace.set(tailordb.namespace, tailordb.types);
  }

  const validation = await validateAndDetectMigrations(
    client,
    context.workspaceId,
    typesByNamespace,
    context.config,
    context.noSchemaCheck,
    context.tailorDBInputs,
    context.migrationRecoveryProfile,
  );
  const approvedRepairs = context.checkpointRepairs;
  const repairPlanChanged =
    approvedRepairs.length !== validation.checkpointRepairs.length ||
    validation.checkpointRepairs.some(
      (repair) =>
        !approvedRepairs.some(
          (approved) =>
            approved.namespace === repair.namespace &&
            approved.from === repair.from &&
            approved.fromHistoryId === repair.fromHistoryId &&
            approved.toHistoryId === repair.toHistoryId,
        ),
    );
  if (repairPlanChanged) {
    throw CLIError({
      code: "DEPLOY_PLAN_STALE",
      message: "Remote migration checkpoint repair changed after deployment planning.",
      suggestion: "Run the deployment again to review the updated repair.",
    });
  }
  for (const [namespace, { tableNames }] of validation.unfinishedRemovals) {
    const unplanned = tableNames.filter(
      (tableName) => !plansTable(result.changeSet.type.deletes, namespace, tableName),
    );
    if (unplanned.length > 0) {
      throw CLIError({
        code: "DEPLOY_PLAN_STALE",
        message: `Tables to delete in namespace ${namespace} changed after deployment planning: ${unplanned.join(", ")}.`,
        suggestion: "Run the deployment again to review the deletion.",
      });
    }
  }
  if (!migrationFileStatesEqual(context.migrationFileState, validation.migrationFileState)) {
    throw CLIError({
      code: "DEPLOY_PLAN_STALE",
      message: "Migration files changed after deployment planning.",
      suggestion: "Run the deployment again to create a fresh plan.",
    });
  }
  assertPendingMigrationsUnchanged(context.pendingMigrations, validation.pendingMigrations);
  const recreatedTables = recreatedTablesOf(validation, context.tailorDBInputs);
  const unexpectedlyRecreated = result.changeSet.type.deletes.filter(
    (del) =>
      isRecreated(result.changeSet, del.request.namespaceName ?? "", del.name) &&
      !recreatedTables.get(del.request.namespaceName ?? "")?.has(del.name),
  );
  if (unexpectedlyRecreated.length > 0) {
    throw CLIError({
      code: "DEPLOY_PLAN_STALE",
      message: `Tables to delete and create again changed after deployment planning: ${unexpectedlyRecreated.map((del) => del.name).join(", ")}.`,
      suggestion: "Run the deployment again to review the deletion.",
    });
  }
  await assertMigrationSkipSteps({
    client,
    workspaceId: context.workspaceId,
    requested: selectSkipStepsOfNamespaces(
      context.migrationSkipSteps,
      context.tailorDBInputs.map((input) => input.namespace),
    ),
    pendingMigrations: validation.pendingMigrations,
    inProgressByNamespace: validation.inProgressMigrations,
  });
  return {
    ...validation,
    migrationMachineUsers: resolveMigrationMachineUsers(context, validation.pendingMigrations),
  };
}

/**
 * Revalidate migration state before the deployment enters any mutation phase.
 * @param client - Operator client instance
 * @param result - Planned TailorDB changes
 */
export async function preflightTailorDB(
  client: OperatorClient,
  result: TailorDBPlanResult,
): Promise<void> {
  await validateTailorDBMigrationState(client, result);
}

/**
 * Return a partially applied migration's tables to their Pre-phase shape after
 * its Post-phase stopped partway, so the next deploy finds the schema it resumes from.
 * @param tracking - What this apply has done so far
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param changeSet - TailorDB change set
 * @param migration - Migration whose Post-phase failed
 * @param finalMigration - The last pending migration of the namespace
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @param attemptedTables - Tables the migration's phases touched
 * @param gqlPermissionUndo - Records how to undo each GraphQL permission the migration wrote
 */
async function reapplyPrePhaseAfterPostPhaseFailure(
  tracking: ApplyTracking,
  client: OperatorClient,
  workspaceId: string,
  changeSet: TailorDBChangeSet,
  migration: PendingMigration,
  finalMigration: PendingMigration,
  phaseSettings: MigrationPhaseSettings,
  attemptedTables: Set<string>,
  gqlPermissionUndo: GqlPermissionUndo,
): Promise<void> {
  try {
    await executeSingleMigrationPrePhase(
      tracking,
      client,
      workspaceId,
      changeSet,
      migration,
      finalMigration,
      phaseSettings,
      attemptedTables,
      gqlPermissionUndo,
    );
  } catch (error) {
    logger.warn(
      `Could not return migration ${migration.namespace}/${formatMigrationNumber(migration.number)} to its pre-migration schema: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    logger.log("The original migration error is reported below.");
  }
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
    logger.warn(
      `Could not clear the in-progress record of migration ${namespace}/${formatMigrationNumber(migration.number)}: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    logger.log(
      "Its schema is left as it is, the migration stays in progress, and its tables stay in maintenance mode; " +
        (kind === "main"
          ? "settle it with 'tailor tailordb migration resolve'."
          : "deploy again to resume it."),
    );
    return state;
  }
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

function describeSkippedTables(tables: readonly string[]): string {
  return tables.length > 0 ? `Restricted tables: ${tables.join(", ")}. ` : "";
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

function restrictedByDeploy(
  namespaceName: string,
  tableNames: Iterable<string>,
  history: RestrictionHistory,
): string[] {
  if (!history.maintenanceMode) return [];
  return [...new Set(tableNames)]
    .filter((tableName) => {
      const captured = history.captured.get(namespaceName)?.get(tableName);
      return (
        history.resumed ||
        !captured ||
        acceptsMigrationWrites(captured) ||
        history.touched.has(tableName)
      );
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

async function clearRecordAfterRelease(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
): Promise<void> {
  try {
    await clearMaintenanceModeRecord(client, workspaceId, namespaceName);
  } catch (error) {
    logger.warn(
      `Namespace '${namespaceName}' left maintenance mode, but its record could not be removed: ${toError(error).message}`,
    );
    logger.log("A later deploy removes it.");
  }
}

/**
 * Find the namespaces whose migration checkpoint no longer matches the one
 * this deploy expects, so their table settings are not restored over a
 * concurrent deploy's.
 * @param client - Operator client instance
 * @param workspaceId - Target workspace ID
 * @param expectedCheckpoints - Checkpoint this deploy expects in each namespace
 * @param outcome - What the deploy does about such a namespace, stated after what failed in its error
 * @returns The error to report for each namespace whose checkpoint changed or could not be read
 */
async function findUnownedMigrationCheckpoints(
  client: OperatorClient,
  workspaceId: string,
  expectedCheckpoints: ReadonlyMap<string, ExpectedMigrationCheckpoint>,
  outcome: string,
): Promise<Map<string, CLIError>> {
  const unowned = new Map<string, CLIError>();
  for (const [namespaceName, expectedCheckpoint] of expectedCheckpoints) {
    try {
      const remoteState = await fetchRemoteMigrationState(
        client,
        resourceTrn(workspaceId, "tailordb", namespaceName),
      );
      if (isCheckpointStillOwned(remoteState, expectedCheckpoint)) continue;

      unowned.set(
        namespaceName,
        CLIError({
          code: "MIGRATION_CHECKPOINT_CONFLICT",
          message: `Migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} advanced concurrently to ${describeMigrationCheckpoint(remoteState.number)}. ${outcome}`,
        }),
      );
    } catch (checkpointReadError) {
      unowned.set(
        namespaceName,
        CLIError({
          code: "MIGRATION_CHECKPOINT_UNVERIFIED",
          message:
            `Could not verify ownership of migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} before restoring table settings. ` +
            `${outcome} Reason: ${checkpointReadError instanceof Error ? checkpointReadError.message : String(checkpointReadError)}`,
        }),
      );
    }
  }
  return unowned;
}

/** Lifts the maintenance mode an apply held; run it once the deploy settles. */
export type MaintenanceModeRelease = (
  client: OperatorClient,
) => Promise<MaintenanceReport | undefined>;

export type ApplyTailorDBOptions = {
  /**
   * Receives the release of a `"deploy"` maintenance mode instead of the
   * apply running it, so the caller can keep the migrated namespaces
   * restricted until the rest of the deploy is applied. The caller must run
   * it even when the apply throws afterwards.
   */
  holdMaintenanceMode?: ((release: MaintenanceModeRelease) => void) | undefined;
};

/**
 * Apply TailorDB-related changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned TailorDB changes
 * @param phase - Apply phase (defaults to "create-update")
 * @param options - Apply options
 * @returns How long migrations kept tables in maintenance mode, when any ran
 */
export async function applyTailorDB(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planTailorDB>>,
  phase: Exclude<ApplyPhase, "delete"> = "create-update",
  options: ApplyTailorDBOptions = {},
): Promise<MaintenanceReport | undefined> {
  const { changeSet } = result;
  if (phase === "create-update") return applyCreateUpdate(client, result, options);
  if (phase === "delete-resources") {
    // Delete GQL permissions first, then tables
    await Promise.all(
      changeSet.gqlPermission.deletes.map((del) => client.deleteTailorDBGQLPermission(del.request)),
    );
    await Promise.all(changeSet.type.deletes.map((del) => client.deleteTailorDBType(del.request)));
    return undefined;
  }
  // Services only
  await Promise.all(
    changeSet.service.deletes.map((del) => client.deleteTailorDBService(del.request)),
  );
  return undefined;
}

async function applyCreateUpdate(
  client: OperatorClient,
  result: TailorDBPlanResult,
  options: ApplyTailorDBOptions,
): Promise<MaintenanceReport | undefined> {
  const { changeSet, context: migrationContext } = result;
  const maintenanceMode = migrationContext.config.maintenanceMode ?? "migration";
  const phaseSettings: MigrationPhaseSettings = {
    tailorDBInputs: migrationContext.tailorDBInputs,
    executorUsedTables: migrationContext.executorUsedTables,
    restricted: maintenanceMode !== false,
  };

  // Plan-time validation makes dry runs fail fast. Repeat the full validation
  // at the apply boundary because migration files, remote checkpoints, or the
  // remote schema may have changed while waiting for confirmation.
  const validation = await validateTailorDBMigrationState(client, result);
  const {
    pendingMigrations,
    checkpointRepairs,
    namespacesWithMigrations,
    migrationHistoryIds,
    staleInProgress,
    maintenanceModeCheckpoints,
    unfinishedRemovals,
    migrationMachineUsers,
  } = validation;

  // Resolved before any mutation below -- including the checkpoint-repair
  // labels right after this -- so a lookup failure other than "the site
  // doesn't exist yet" (a permission error, a transient platform error,
  // ...) aborts before any TailorDB migration state changes instead of
  // after.
  const migrationsRequiringScripts = pendingMigrations.filter((m) => m.hasScript);
  const migrationCtx = migrationMachineUsers
    ? await buildMigrationContextForScripts(
        client,
        migrationContext,
        migrationMachineUsers,
        phaseSettings.restricted,
        migrationHistoryIds,
      )
    : undefined;

  for (const repair of checkpointRepairs) {
    await updateMigrationLabel(
      client,
      migrationContext.workspaceId,
      repair.namespace,
      repair.to,
      repair.toHistoryId,
    );
    logger.info(
      `Migration checkpoint for namespace ${repair.namespace} reset: ${formatMigrationNumber(repair.from)} → 0000.`,
    );
  }

  for (const stale of staleInProgress) {
    await clearMigrationInProgress(client, migrationContext.workspaceId, stale.namespace);
    await removeRunResources(
      client,
      migrationContext.workspaceId,
      stale.namespace,
      stale.migrationNumber,
    );
  }

  const tracking = createApplyTracking();
  for (const [namespace, { tableNames }] of unfinishedRemovals) {
    await deletePlannedTables(
      tracking.deletedResources,
      client,
      changeSet,
      namespace,
      new Set(tableNames),
    );
    await clearCleanupRecord(client, migrationContext.workspaceId, namespace);
  }

  const migratingNamespaceNames = new Set(pendingMigrations.map((m) => m.namespace));
  let maintenance: MaintenanceReport | undefined;
  if (pendingMigrations.length > 0) {
    maintenance = await applyWithMigrations({
      client,
      changeSet,
      migrationContext,
      phaseSettings,
      validation,
      migrationsRequiringScripts,
      migrationCtx,
      tracking,
      holdMaintenanceMode: maintenanceMode === "deploy" ? options.holdMaintenanceMode : undefined,
    });
  } else {
    await applyWithoutMigrations(client, changeSet, migrationContext, tracking.deletedResources);
  }

  // Skip when pending migrations ran: each already bumped the label, and
  // re-pinning to working_tree_max could mask one left intentionally pending
  // (e.g. a missing script).
  if (namespacesWithMigrations.length > 0 && pendingMigrations.length === 0) {
    await reconcileMigrationLabels(
      client,
      migrationContext.workspaceId,
      namespacesWithMigrations,
      migrationHistoryIds,
      deployCommandContext(migrationContext),
    );
  }

  for (const namespaceName of Object.keys(maintenanceModeCheckpoints)) {
    if (migratingNamespaceNames.has(namespaceName)) continue;
    await clearRecordAfterRelease(client, migrationContext.workspaceId, namespaceName);
  }
  return maintenance;
}

function optionalToRequiredSuggestion(context: TailorDBPlanResult["context"]): string {
  const generateCommand = formatMigrationGenerateHint(context.config.path);
  return (
    "Fill in those records first, for example with `tailor query`, then deploy again. " +
    `For a namespace with \`migration\` configured, run ${generateCommand} instead to fill them in with a migration script during the deploy.`
  );
}

function completedStepsRequiredFieldSuggestion(migration: PendingMigration): string {
  const steps = migration.scriptForm?.kind === "steps" ? migration.scriptForm.order : [];
  const skipSteps = assertDefined(
    formatMigrationSkipSteps(new Map([[migration.namespace, steps]])),
    `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} kept a step run without steps.`,
  );
  return (
    "Every step completed, so the next deploy retries only the schema changes and runs the steps again only when you add, remove, or rename a step, change the order the steps run in, or the earlier run is no longer available. " +
    "Editing a completed step has no effect. " +
    "To fill in the records without a value, rename the step that should fill them and update the `dependsOn` lists that name it, or add a step that fills them. " +
    `Every step then runs again from the beginning; to keep the others from running twice, pass --migration-skip-steps ${skipSteps} to that deploy, leaving out a renamed step, which cannot be skipped.`
  );
}

interface MigrationApplyInput {
  client: OperatorClient;
  changeSet: TailorDBChangeSet;
  migrationContext: TailorDBPlanResult["context"];
  phaseSettings: MigrationPhaseSettings;
  validation: ValidateAndDetectResult;
  migrationsRequiringScripts: PendingMigration[];
  migrationCtx: MigrationContext | undefined;
  tracking: ApplyTracking;
  /** Set only when a `"deploy"` maintenance mode is held for the caller to release. */
  holdMaintenanceMode: ApplyTailorDBOptions["holdMaintenanceMode"];
}

interface PendingMigrationIndex {
  firstByNamespace: Map<string, PendingMigration>;
  lastByNamespace: Map<string, PendingMigration>;
  deletedTables: Map<string, Set<string>>;
  /** `<namespace>/<table>` of every table in some pending migration's snapshot. */
  snapshotTableKeys: Set<string>;
}

interface MigrationFlow extends Omit<MigrationApplyInput, "holdMaintenanceMode"> {
  migratingNamespaces: ReadonlySet<string>;
  pending: PendingMigrationIndex;
  /** Schema state before each namespace's first pending migration. */
  preMigrationSnapshots: Map<string, SchemaSnapshot>;
  /** Settings captured before this deploy restricted any table. */
  restrictionState: MigrationRestrictionState;
  /** Captured settings, with a maintenance mode an earlier deploy recorded released. */
  settingsBeforeMaintenanceMode: MigrationRestrictionState;
  timeline: MaintenanceTimeline | undefined;
}

/** What each migrating namespace's tables return to once the migrations settle. */
interface RestorationState {
  snapshots: Map<string, SchemaSnapshot>;
  settings: MigrationRestrictionState;
  /** Checkpoint a namespace must still be at for its next migration to start and its tables to be restored. */
  checkpoints: Map<string, ExpectedMigrationCheckpoint>;
  skipped: Set<string>;
}

interface MigrationRunLog {
  reached: Set<PendingMigration>;
  partial: Map<string, PendingMigration>;
  unrolledBack: ({ migration: PendingMigration } & RollbackLeftovers)[];
  touchedTables: { namespace: string; tables: ReadonlySet<string> }[];
  recordedNamespaces: Set<string>;
}

interface MigrationAttempt {
  migration: PendingMigration;
  /** The last pending migration of the namespace. */
  finalMigration: PendingMigration;
  attemptedTables: Set<string>;
  inProgress: boolean;
  /** Whether an earlier deploy may have applied this migration's Pre-phase, recorded or not. */
  resumesPrePhase: boolean;
  runsSteps: boolean;
  runsMain: boolean;
  rollsBackOnFailure: boolean;
  gqlPermissionUndo: GqlPermissionUndo;
}

type MigrationFailure = { error: unknown };

interface MigrationOutcome {
  failure: MigrationFailure | undefined;
  /** Errors to report alongside the failure. */
  restorationFailures: Record<string, Error>;
}

interface LocalDefinitionWrites {
  /** Planned creates that the migrations did not perform, by namespace. */
  creates: Map<string, TailorDBChangeSet["type"]["creates"]>;
  /** Local definitions that differ from the last pending migration, by namespace and table name. */
  updates: Map<string, Record<string, TailorDBSnapshotType>>;
}

async function applyWithMigrations(
  input: MigrationApplyInput,
): Promise<MaintenanceReport | undefined> {
  const { holdMaintenanceMode, ...flowInput } = input;
  const { client, changeSet, migrationContext, phaseSettings, validation, tracking } = input;
  // Migration flow: Execute each migration sequentially (pre -> script -> post)
  // This ensures intermediate states are properly handled when scripts depend on them

  const migratingNamespaces = new Set(validation.pendingMigrations.map((m) => m.namespace));
  const restrictionState = await captureMigrationRestrictionState(
    client,
    migrationContext.workspaceId,
    migratingNamespaces,
  );

  // Create/update services once at the beginning (services don't need per-migration handling)
  await executeServicesCreation(client, changeSet);

  const pending = indexPendingMigrations(validation.pendingMigrations, tracking.migrationSnapshots);
  const preMigrationSnapshots = loadPreMigrationSnapshots(pending.firstByNamespace);
  const flow: MigrationFlow = {
    ...flowInput,
    migratingNamespaces,
    pending,
    preMigrationSnapshots,
    restrictionState,
    settingsBeforeMaintenanceMode: releaseRecordedMaintenanceModes(
      migrationContext,
      pending.firstByNamespace,
      preMigrationSnapshots,
      restrictionState,
      validation.maintenanceModeCheckpoints,
    ),
    timeline: phaseSettings.restricted ? new MaintenanceTimeline() : undefined,
  };

  const deferredGqlPermissionKeys = await applyChangesBeforeMigrations(flow);

  if (flow.migrationsRequiringScripts.length > 0) {
    logger.info(`Executing ${flow.migrationsRequiringScripts.length} data migration(s)...`);
    logger.newline();
  }

  const restoration: RestorationState = {
    snapshots: new Map(flow.preMigrationSnapshots),
    settings: new Map(flow.settingsBeforeMaintenanceMode),
    checkpoints: new Map(
      [...pending.firstByNamespace.keys()].map((namespaceName) => [
        namespaceName,
        assertDefined(
          validation.checkpoints.get(namespaceName),
          "validation read the checkpoint of every namespace with pending migrations",
        ),
      ]),
    ),
    skipped: new Set(),
  };
  const runLog: MigrationRunLog = {
    reached: new Set(),
    partial: new Map(),
    unrolledBack: [],
    touchedTables: [],
    recordedNamespaces: new Set(),
  };
  const runFailure = await runPendingMigrations(flow, restoration, runLog);

  flow.timeline?.enter("restore");
  const verified = await verifyRestorationCheckpoints(flow, restoration, runLog, runFailure);
  const { restorationFailures } = verified;
  const failure = verified.failure ?? (await applyLocalDefinitions(flow, restoration));
  keepPartialMigrationsRestricted(flow, restoration, runLog);

  const held = failure ? undefined : holdMaintenanceMode;
  let unrestored: readonly RestrictedTables[] = [];
  if (held) {
    flow.timeline?.enter("remainingDeploy");
    held((releaseClient) => releaseHeldMaintenanceMode(flow, restoration, runLog, releaseClient));
  } else {
    unrestored = await restoreAfterMigrations(flow, restoration, runLog, {
      failure,
      restorationFailures,
    });
  }
  warnIncompleteRollbacks(flow, restoration, runLog, unrestored);
  if (failure) {
    flow.timeline?.finish();
    const { error } = failure;
    if (error instanceof Error && Object.keys(restorationFailures).length > 0) {
      throw withErrorDiagnostics(error, {
        causes: { ...getErrorDiagnostics(error).causes, ...restorationFailures },
      });
    }
    throw error;
  }
  const maintenance = held ? undefined : finishMaintenance(flow);

  await applyDeferredGqlPermissions(flow, deferredGqlPermissionKeys);
  await applyRemainingDeletions(client, changeSet, tracking.deletedResources, (del) =>
    excludeFromRestoration(restoration, del),
  );

  // Write table metadata, which the migration phases above do not.
  // Tables inside migrating namespaces only exist once their phases have run,
  // so this waits until every table in the change set is present. Skipping it
  // would leave a cross-config dependency record unwritten on any deploy that
  // carries a migration, and the owner's next solo deploy would turn
  // publishing off without asking.
  await Promise.all(
    [...changeSet.type.creates, ...changeSet.type.updates, ...changeSet.type.unchanged].flatMap(
      (entry) => (entry.metaRequest ? [writeMetadataLabels(client, entry.metaRequest)] : []),
    ),
  );
  return maintenance;
}

function indexPendingMigrations(
  pendingMigrations: PendingMigration[],
  migrationSnapshots: MigrationSnapshotCache,
): PendingMigrationIndex {
  const index: PendingMigrationIndex = {
    firstByNamespace: new Map(),
    lastByNamespace: new Map(),
    deletedTables: new Map(),
    snapshotTableKeys: new Set(),
  };
  for (const migration of pendingMigrations) {
    const first = index.firstByNamespace.get(migration.namespace);
    if (!first || migration.number < first.number) {
      index.firstByNamespace.set(migration.namespace, migration);
    }
    const last = index.lastByNamespace.get(migration.namespace);
    if (!last || migration.number > last.number) {
      index.lastByNamespace.set(migration.namespace, migration);
    }
    const deleted = index.deletedTables.get(migration.namespace) ?? new Set<string>();
    for (const tableName of getTablesDeletedAfterCheckpoint(migration.diff)) deleted.add(tableName);
    index.deletedTables.set(migration.namespace, deleted);
    for (const tableName of Object.keys(migrationSnapshots.load(migration).tables)) {
      index.snapshotTableKeys.add(`${migration.namespace}/${tableName}`);
    }
  }
  return index;
}

/**
 * Reconstruct the schema state before each namespace's first pending migration.
 * @param firstByNamespace - First pending migration of each namespace
 * @returns Schema state before each namespace's first pending migration
 */
function loadPreMigrationSnapshots(
  firstByNamespace: ReadonlyMap<string, PendingMigration>,
): Map<string, SchemaSnapshot> {
  const preMigrationSnapshots = new Map<string, SchemaSnapshot>();
  for (const [namespace, first] of firstByNamespace) {
    const snapshot = reconstructSnapshotFromMigrations(first.migrationsDir, first.number - 1);
    if (!snapshot) {
      throw CLIError({
        code: "MIGRATION_HISTORY_INVALID",
        message: `Cannot reconstruct the schema state before migration ${formatMigrationNumber(first.number)} for namespace "${namespace}"`,
      });
    }
    preMigrationSnapshots.set(namespace, snapshot);
  }
  return preMigrationSnapshots;
}

/**
 * Release the maintenance mode an earlier deploy recorded at the checkpoint before each
 * namespace's first pending migration from a copy of the captured settings. The captured
 * settings themselves stay as they are, so restricting the namespace leaves those tables alone.
 * @param migrationContext - Planned TailorDB context
 * @param firstByNamespace - First pending migration of each namespace
 * @param preMigrationSnapshots - Schema state before each namespace's first pending migration
 * @param restrictionState - Captured table settings
 * @param maintenanceModeCheckpoints - Checkpoint of each namespace's recorded maintenance mode
 * @returns Captured settings with the recorded maintenance modes released
 */
function releaseRecordedMaintenanceModes(
  migrationContext: TailorDBPlanResult["context"],
  firstByNamespace: ReadonlyMap<string, PendingMigration>,
  preMigrationSnapshots: ReadonlyMap<string, SchemaSnapshot>,
  restrictionState: MigrationRestrictionState,
  maintenanceModeCheckpoints: Readonly<Record<string, number>>,
): MigrationRestrictionState {
  const released = new Map(restrictionState);
  for (const [namespace, first] of firstByNamespace) {
    const input = migrationContext.tailorDBInputs.find((entry) => entry.namespace === namespace);
    const capturedSettings = restrictionState.get(namespace);
    const snapshot = preMigrationSnapshots.get(namespace);
    if (
      maintenanceModeCheckpoints[namespace] === first.number - 1 &&
      input &&
      capturedSettings &&
      snapshot
    ) {
      released.set(
        namespace,
        releaseRecordedMaintenanceMode(
          capturedSettings,
          snapshot,
          input,
          migrationContext.executorUsedTables,
        ),
      );
    }
  }
  return released;
}

/**
 * The migration of a namespace whose Pre-phase an earlier deploy may have applied: the one
 * recorded as in progress, or the one an interrupted deploy left without recording it.
 * @param validation - Validation result of this deploy
 * @param namespace - TailorDB namespace
 * @returns The migration's number, or `undefined` when no earlier deploy left one
 */
function migrationWithEarlierPrePhase(
  validation: ValidateAndDetectResult,
  namespace: string,
): number | undefined {
  return (
    validation.inProgressMigrations[namespace]?.number ??
    validation.interruptedMigrations[namespace]
  );
}

function isOutsideMigrations(flow: MigrationFlow, namespaceName: string | undefined): boolean {
  return namespaceName !== undefined && !flow.migratingNamespaces.has(namespaceName);
}

/**
 * Apply the planned changes the migration loop would otherwise drop. The loop only
 * touches the types named by some pending migration's diff; changes planned for every
 * other namespace must go through the normal flow or they would be silently dropped.
 * A migrating namespace's planned creates that already exist in the schema state before
 * its first pending migration — the whole baseline on a fresh-workspace replay, and
 * every table when the pending migration is data-only — are equally dropped by the loop
 * and run here too, built from that snapshot so scripts see the checkpoint state rather
 * than the final schema. One that the first pending migration removes or renames away
 * also gets the snapshot's GraphQL permission: no Pre-phase writes one before that
 * migration's checkpoint, and resuming the migration verifies it. Every other planned
 * create and update in a migrating namespace waits until every migration has
 * committed: enforcing the final schema earlier could
 * apply a change whose migration has not run. Tables a pending migration removes or
 * renames away have no planned create, so the workspace lacks them on a fresh replay;
 * they are created here from the snapshot too, and the migration that removes them
 * deletes them again. A planned create that the plan also deletes, other than an
 * unfinished removal, names a table the workspace has and a pending migration removes:
 * the workspace's table is recorded as created instead, so the migrations write it until
 * that migration deletes it, and a later migration that adds it back creates it again.
 * Planned deletes are irreversible and stay last.
 * @param flow - Migration flow
 * @returns `<namespace>/<table>` of the GraphQL permissions to apply once migrations settle
 */
async function applyChangesBeforeMigrations(flow: MigrationFlow): Promise<Set<string>> {
  const { client, changeSet, migrationContext, phaseSettings, pending, validation, tracking } =
    flow;
  const { processedTables } = tracking;
  const deferredGqlPermissionKeys = new Set(
    [...changeSet.gqlPermission.creates, ...changeSet.gqlPermission.updates]
      .filter((permission) => {
        const namespaceName = permission.request.namespaceName;
        return (
          migrationContext.noSchemaCheck &&
          namespaceName !== undefined &&
          flow.migratingNamespaces.has(namespaceName) &&
          !pending.snapshotTableKeys.has(`${namespaceName}/${permission.name}`)
        );
      })
      .map((permission) => `${permission.request.namespaceName}/${permission.name}`),
  );

  try {
    for (const create of changeSet.type.creates) {
      const namespaceName = create.request.namespaceName;
      if (isOutsideMigrations(flow, namespaceName)) {
        await client.createTailorDBType(create.request);
        continue;
      }
      const tableName = create.request.tailordbType?.name;
      if (!namespaceName || !tableName) continue;
      const tableKey = namespacedTableKey(namespaceName, tableName);
      if (
        isRecreated(changeSet, namespaceName, tableName) &&
        !validation.unfinishedRemovals.get(namespaceName)?.tableNames.includes(tableName)
      ) {
        processedTables.created.add(tableKey);
        if (plansTable(changeSet.gqlPermission.deletes, namespaceName, tableName)) {
          processedTables.gqlPermissionsProcessed.add(tableKey);
        }
        continue;
      }
      const priorTable = flow.preMigrationSnapshots.get(namespaceName)?.tables[tableName];
      if (!priorTable) continue;
      // Recorded so the pre-phase GQL-permission fallback does not create
      // the type a second time.
      processedTables.created.add(tableKey);
      await client.createTailorDBType(
        omitUndefined({
          workspaceId: create.request.workspaceId,
          namespaceName,
          tailordbType: generateMigrationPhaseManifest(priorTable, namespaceName, phaseSettings),
        }),
      );
      const firstMigration = pending.firstByNamespace.get(namespaceName);
      if (firstMigration && getTablesDeletedAfterCheckpoint(firstMigration.diff).has(tableName)) {
        await createSnapshotGqlPermission(
          tracking,
          client,
          migrationContext.workspaceId,
          namespaceName,
          tableName,
          priorTable.permissions?.gql,
        );
      }
    }
    for (const [namespaceName, removedTables] of pending.deletedTables) {
      await createRemovedBaselineTables(flow, namespaceName, removedTables);
    }
    for (const update of changeSet.type.updates) {
      if (!isOutsideMigrations(flow, update.request.namespaceName)) continue;
      await client.updateTailorDBType(update.request);
    }
  } catch (error) {
    handleOptionalToRequiredError(error, optionalToRequiredSuggestion(migrationContext));
  }
  await Promise.all([
    ...changeSet.gqlPermission.creates
      .filter((create) => isOutsideMigrations(flow, create.request.namespaceName))
      .map((create) => client.createTailorDBGQLPermission(create.request)),
    ...changeSet.gqlPermission.updates
      .filter((update) => isOutsideMigrations(flow, update.request.namespaceName))
      .map((update) => client.updateTailorDBGQLPermission(update.request)),
  ]);
  return deferredGqlPermissionKeys;
}

/**
 * Create the checkpoint's tables that a pending migration removes or renames away and the
 * workspace lacks, which the plan does not create because the final schema omits them. A
 * script that runs before the removing migration needs them, and so does every foreign key
 * that references them.
 * @param flow - Migration flow
 * @param namespaceName - Migrating namespace
 * @param removedTables - Tables some pending migration of the namespace removes or renames away
 */
async function createRemovedBaselineTables(
  flow: MigrationFlow,
  namespaceName: string,
  removedTables: ReadonlySet<string>,
): Promise<void> {
  const { client, migrationContext, phaseSettings, tracking } = flow;
  const snapshot = flow.preMigrationSnapshots.get(namespaceName);
  const candidates = [...removedTables].filter(
    (tableName) =>
      snapshot?.tables[tableName] !== undefined &&
      !tracking.processedTables.created.has(namespacedTableKey(namespaceName, tableName)),
  );
  if (!snapshot || candidates.length === 0) return;
  const remoteTables = new Set(
    (
      await fetchAllTolerant(async (pageToken, maxPageSize) => {
        const { tailordbTypes, nextPageToken } = await client.listTailorDBTypes({
          workspaceId: migrationContext.workspaceId,
          namespaceName,
          pageToken,
          pageSize: maxPageSize,
        });
        return [tailordbTypes, nextPageToken];
      })
    ).map((type) => type.name),
  );
  for (const tableName of candidates) {
    const priorTable = snapshot.tables[tableName];
    if (!priorTable || remoteTables.has(tableName)) continue;
    tracking.processedTables.created.add(namespacedTableKey(namespaceName, tableName));
    await client.createTailorDBType({
      workspaceId: migrationContext.workspaceId,
      namespaceName,
      tailordbType: generateMigrationPhaseManifest(priorTable, namespaceName, phaseSettings),
    });
    await createSnapshotGqlPermission(
      tracking,
      client,
      migrationContext.workspaceId,
      namespaceName,
      tableName,
      priorTable.permissions?.gql,
    );
  }
}

async function runPendingMigrations(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<MigrationFailure | undefined> {
  const { client, migrationContext } = flow;
  try {
    flow.timeline?.enter("restrict");
    // A committed checkpoint drops its migration from the next run's pending set.
    if (flow.phaseSettings.restricted) {
      await applyMigrationRestrictions(
        client,
        flow.preMigrationSnapshots,
        flow.restrictionState,
        migrationContext.tailorDBInputs,
        migrationContext.executorUsedTables,
        migrationContext.workspaceId,
      );
    }
    for (const migration of flow.validation.pendingMigrations) {
      await runMigration(flow, migration, restoration, runLog);
    }

    if (flow.migrationsRequiringScripts.length > 0) {
      logger.newline();
      logger.success(`All data migrations completed successfully.`);
    }
    return undefined;
  } catch (error) {
    return { error };
  }
}

async function runMigration(
  flow: MigrationFlow,
  migration: PendingMigration,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<void> {
  runLog.reached.add(migration);
  const attemptedTables = new Set<string>();
  runLog.touchedTables.push({ namespace: migration.namespace, tables: attemptedTables });
  const inProgress =
    flow.validation.inProgressMigrations[migration.namespace]?.number === migration.number;
  const runsSteps = usesStepRunner(migration.scriptForm, inProgress);
  const attempt: MigrationAttempt = {
    migration,
    finalMigration: assertDefined(
      flow.pending.lastByNamespace.get(migration.namespace),
      "every pending migration's namespace is indexed",
    ),
    attemptedTables,
    inProgress,
    resumesPrePhase:
      migrationWithEarlierPrePhase(flow.validation, migration.namespace) === migration.number,
    runsSteps,
    runsMain: migration.hasScript && !runsSteps,
    rollsBackOnFailure:
      runsSteps &&
      migration.scriptForm?.kind === "steps" &&
      migration.scriptForm.rollbackOnFailure === true,
    gqlPermissionUndo: new Map(),
  };
  await runPreMigrationPhase(flow, attempt, restoration, runLog);
  await runPostMigrationPhase(flow, attempt, restoration, runLog);
  await commitMigration(flow, attempt, restoration, runLog);
}

async function runPreMigrationPhase(
  flow: MigrationFlow,
  attempt: MigrationAttempt,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<void> {
  const { client, changeSet, phaseSettings, migrationCtx } = flow;
  const {
    migration,
    finalMigration,
    attemptedTables,
    inProgress,
    rollsBackOnFailure,
    gqlPermissionUndo,
  } = attempt;
  flow.timeline?.enter("preMigration");
  try {
    // Pre-migration phase: Create/update tables with breaking fields as optional
    await withSpan("apply.tailorDB.migration.prePhase", () =>
      executeSingleMigrationPrePhase(
        flow.tracking,
        client,
        flow.migrationContext.workspaceId,
        changeSet,
        migration,
        finalMigration,
        phaseSettings,
        attemptedTables,
        gqlPermissionUndo,
      ),
    );

    // Script execution (only if migrate.ts exists for this migration)
    if (migration.hasScript && migrationCtx) {
      await withSpan("apply.tailorDB.migration.script", () =>
        executeMigrations(
          migrationCtx,
          [migration],
          restoration.checkpoints,
          flow.validation.inProgressMigrations,
          flow.timeline,
        ),
      );
    }
  } catch (error) {
    const shouldKeepPreMigrationSchema =
      isMigrationOutcomeUnknown(error) ||
      (rollsBackOnFailure
        ? !isRollbackSafe(error, inProgress)
        : inProgress || isMigrationPartiallyApplied(error));
    if (shouldKeepPreMigrationSchema) {
      runLog.partial.set(migration.namespace, migration);
      throw error;
    }
    const recordMayExist = inProgress || isMigrationPartiallyApplied(error);
    throw await rollbackMigration(flow, attempt, restoration, runLog, error, recordMayExist);
  }
}

/**
 * Whether a failure of a migration that asked to be rolled back leaves no step writing. A resumed
 * migration's earlier workflow execution is only known to have ended when the runner observed it,
 * so a failure that happened before the runner (a Pre-phase or bundling error) does not count.
 * @param error - The failure of the Pre-phase or the script
 * @param inProgress - Whether an earlier deploy left the migration in progress
 * @returns True when rolling back cannot race a running step
 */
function isRollbackSafe(error: unknown, inProgress: boolean): boolean {
  if (isMigrationRunEnded(error)) return true;
  return !inProgress && !isMigrationPartiallyApplied(error);
}

async function runPostMigrationPhase(
  flow: MigrationFlow,
  attempt: MigrationAttempt,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<void> {
  const { client, changeSet, phaseSettings } = flow;
  const {
    migration,
    finalMigration,
    attemptedTables,
    inProgress,
    runsSteps,
    rollsBackOnFailure,
    gqlPermissionUndo,
  } = attempt;
  flow.timeline?.enter("postMigration");
  try {
    await withSpan("apply.tailorDB.migration.postPhase", () =>
      executeSingleMigrationPostPhase(
        flow.tracking,
        client,
        flow.migrationContext.workspaceId,
        changeSet,
        migration,
        phaseSettings,
        attemptedTables,
      ),
    );
  } catch (error) {
    if (!rollsBackOnFailure && (inProgress || runsSteps)) {
      runLog.partial.set(migration.namespace, migration);
      await reapplyPrePhaseAfterPostPhaseFailure(
        flow.tracking,
        client,
        flow.migrationContext.workspaceId,
        changeSet,
        migration,
        finalMigration,
        phaseSettings,
        attemptedTables,
        gqlPermissionUndo,
      );
      handleOptionalToRequiredError(error, completedStepsRequiredFieldSuggestion(migration));
    }
    const failure = await rollbackMigration(flow, attempt, restoration, runLog, error, true);
    if (isRollbackSkippedWithRecord(failure)) {
      await reapplyPrePhaseAfterPostPhaseFailure(
        flow.tracking,
        client,
        flow.migrationContext.workspaceId,
        changeSet,
        migration,
        finalMigration,
        phaseSettings,
        attemptedTables,
        gqlPermissionUndo,
      );
    }
    throw failure;
  }
}

/**
 * Roll a failed migration's schema back. A migration that asked to be rolled back, or whose `main`
 * run is recorded, clears its in-progress record first, because a record that survives a rollback
 * describes a schema the namespace no longer has.
 * @param flow - Migration flow
 * @param attempt - Attempt that failed
 * @param restoration - What the tables return to, updated in place
 * @param runLog - Receives what the rollback could not revert
 * @param error - The failure that triggered the rollback
 * @param recordMayExist - Whether the migration may still be recorded as in progress; a failure that
 * settled the record itself, such as a Pre-phase schema error, leaves nothing to clear
 * @returns The error to raise in place of the failure
 */
async function rollbackMigration(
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
  const attemptedTables = new Set(attempt.attemptedTables);
  for (const tableName of readRollbackScope(
    flow.tracking.migrationSnapshots,
    migration,
    finalMigration,
    gqlPermissionUndo,
    resumesPrePhase,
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
 * Pre-phase wrote. A resumed migration's snapshot-derived permissions replace this deploy's undo
 * records, because a forced update after an SDK upgrade, or a write over a permission the earlier
 * Pre-phase already set, records the permission that Pre-phase installed as the one to restore. A
 * failure to read the prior checkpoint is logged, so the rollback of this deploy's own writes and
 * the original error go ahead.
 * @param migrationSnapshots - Migration snapshots of this apply
 * @param migration - The migration being rolled back
 * @param finalMigration - The last pending migration of the namespace
 * @param gqlPermissionUndo - Undo records of this attempt, updated in place
 * @param resumed - Whether an earlier deploy may have applied the migration's Pre-phase
 * @returns The tables to roll back besides those this deploy wrote
 */
function readRollbackScope(
  migrationSnapshots: MigrationSnapshotCache,
  migration: PendingMigration,
  finalMigration: PendingMigration,
  gqlPermissionUndo: GqlPermissionUndo,
  resumed: boolean,
): ReadonlySet<string> {
  try {
    const tables = resumed
      ? getPreMigrationTargetTableNames(migrationSnapshots, migration)
      : new Set<string>();
    const recordedTables = resumed ? new Set(gqlPermissionUndo.keys()) : undefined;
    for (const [tableName, undo] of gqlPermissionUndoFromSnapshots(
      migrationSnapshots,
      migration,
      finalMigration,
      recordedTables,
    )) {
      if (resumed || !gqlPermissionUndo.has(tableName)) gqlPermissionUndo.set(tableName, undo);
    }
    return tables;
  } catch (error) {
    logger.warn(
      `Could not read migration ${migration.namespace}/${formatMigrationNumber(migration.number)} or its prior checkpoint: ` +
        (error instanceof Error ? error.message : String(error)),
    );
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

async function commitMigration(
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
    );
  } catch (error) {
    await confirmCheckpointAfterUpdateFailure(
      flow,
      attempt,
      error,
      restoration,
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
    logger.warn(
      `Migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} was committed, but post-checkpoint cleanup failed.` +
        (phaseSettings.restricted ? " The leftover resources remain locked." : ""),
    );
    const failure = toError(error);
    throw withErrorDiagnostics(failure, {
      suggestion: [
        `Deploy again to delete the leftover tables, or run ${syncHint}.`,
        getErrorDiagnostics(failure).suggestion,
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  if (recordsCleanup)
    await clearCleanupRecord(client, migrationContext.workspaceId, migration.namespace);
}

async function clearCleanupRecord(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
): Promise<void> {
  try {
    await clearMigrationCleanupRecord(client, workspaceId, namespaceName);
  } catch (error) {
    logger.warn(
      `The tables of namespace '${namespaceName}' that were pending deletion have been deleted, but the record of the pending deletion could not be removed: ${toError(error).message}`,
    );
    logger.log("A later deploy removes it.");
  }
}

/**
 * Read a migration's checkpoint back after its update failed, and return only when the
 * remote checkpoint shows the update was committed.
 * @param flow - Migration flow
 * @param attempt - Attempt whose checkpoint update failed
 * @param updateError - Error the checkpoint update failed with
 * @param restoration - What the tables return to, updated in place
 * @param postMigrationSnapshot - Schema state the migration produced
 */
async function confirmCheckpointAfterUpdateFailure(
  flow: MigrationFlow,
  attempt: MigrationAttempt,
  updateError: unknown,
  restoration: RestorationState,
  postMigrationSnapshot: SchemaSnapshot,
): Promise<void> {
  const { migration } = attempt;
  const expectedHistoryId = flow.validation.migrationHistoryIds[migration.namespace] ?? null;
  let remoteState: Awaited<ReturnType<typeof fetchRemoteMigrationState>>;
  try {
    remoteState = await fetchRemoteMigrationState(
      flow.client,
      resourceTrn(flow.migrationContext.workspaceId, "tailordb", migration.namespace),
    );
  } catch (readbackError) {
    logger.warn(
      `Could not verify migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} after its update failed: ` +
        (readbackError instanceof Error ? readbackError.message : String(readbackError)),
    );
    logger.log(
      "Leaving the post-migration schema unchanged to avoid rolling back a committed checkpoint.",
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
    restoration.snapshots.set(
      migration.namespace,
      includeTablesDeletedAfterCheckpoint(postMigrationSnapshot, migration.diff),
    );
    const resumable =
      remoteState.inProgress?.kind === "steps" &&
      remoteState.inProgress.number === migration.number &&
      (remoteMigrationNumber ?? 0) === migration.number - 1;
    logger.warn(
      `Migration checkpoint ${migration.namespace}/${formatMigrationNumber(migration.number)} could not be confirmed after its update failed; remote remains at ${describeMigrationCheckpoint(remoteMigrationNumber)}. ` +
        "Leaving the post-migration schema unchanged to avoid rolling back a concurrent deployment. " +
        (resumable
          ? `Deploy again to resume the migration; ${COMPLETED_STEPS_ON_RESUME}.`
          : "Repair the checkpoint before retrying."),
    );
    throw updateError;
  }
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

/**
 * Skip restoring each namespace whose checkpoint is no longer the one this deploy
 * expects, or could not be read.
 * @param flow - Migration flow
 * @param restoration - What the tables return to, updated in place
 * @param runLog - What happened while the migrations ran
 * @param runFailure - How the migrations failed, if they did
 * @returns The deploy's failure, and the skipped restorations to report alongside it
 */
async function verifyRestorationCheckpoints(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  runFailure: MigrationFailure | undefined,
): Promise<MigrationOutcome> {
  let failure = runFailure;
  const restorationFailures: Record<string, Error> = {};
  for (const [namespaceName, expectedCheckpoint] of restoration.checkpoints) {
    const error = await checkRestorationCheckpoint(
      flow,
      restoration,
      runLog,
      namespaceName,
      expectedCheckpoint,
    );
    if (!error) continue;
    if (failure) {
      logger.warn(error.message);
      if (error.suggestion) logger.log(error.suggestion);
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
): Promise<CLIError | undefined> {
  const { restricted } = flow.phaseSettings;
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
    return CLIError({
      code: "MIGRATION_CHECKPOINT_UNVERIFIED",
      message:
        `Could not verify ownership of migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} before restoring table settings. ` +
        "Skipping restoration for this namespace and aborting this deployment. " +
        `Reason: ${checkpointReadError instanceof Error ? checkpointReadError.message : String(checkpointReadError)}`,
      suggestion:
        (restricted
          ? `The tables of namespace '${namespaceName}' keep the restrictions this deploy set (${RESTRICTION_EFFECT}). `
          : `The table settings of namespace '${namespaceName}' are left unchanged. `) +
        `${describeSkippedTables(tables)}Run ${statusHint} to check the checkpoint, restore connectivity if it fails, then deploy again.`,
      context: {
        namespace: namespaceName,
        expectedCheckpoint: expectedCheckpoint.number,
        tables,
      },
    });
  }
  if (isCheckpointStillOwned(remoteState, expectedCheckpoint)) return undefined;

  const tables = skipRestoration(flow, restoration, runLog, namespaceName);
  return CLIError({
    code: "MIGRATION_CHECKPOINT_CONFLICT",
    message:
      `Migration checkpoint ${namespaceName}/${describeMigrationCheckpoint(expectedCheckpoint.number)} advanced concurrently to ${describeMigrationCheckpoint(remoteState.number)}. ` +
      "Skipping restoration for this namespace and aborting this deployment.",
    suggestion:
      (restricted
        ? `Another deploy changed the checkpoint, so the tables of namespace '${namespaceName}' keep the restrictions this deploy set (${RESTRICTION_EFFECT}). `
        : `Another deploy changed the checkpoint, so the table settings of namespace '${namespaceName}' are left unchanged. `) +
      `${describeSkippedTables(tables)}Wait for the other deploy to finish, run ${statusHint} to see the checkpoint and any migration in progress, then check the tables before deploying again.`,
    context: {
      namespace: namespaceName,
      expectedCheckpoint: expectedCheckpoint.number,
      remoteCheckpoint: remoteState.number,
      tables,
    },
  });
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

function keepPartialMigrationsRestricted(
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
      `Migration ${namespaceName}/${formatMigrationNumber(migration.number)} is partially applied.`,
      [{ namespace: namespaceName, tables }],
    );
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
  );
  flow.timeline?.finish();
  const namespacesWithRecords = new Set([
    ...runLog.recordedNamespaces,
    ...Object.keys(flow.validation.maintenanceModeCheckpoints),
  ]);
  for (const namespaceName of namespacesWithRecords) {
    if (!restoration.snapshots.has(namespaceName)) continue;
    await clearRecordAfterRelease(restoreClient, migrationContext.workspaceId, namespaceName);
  }
}

async function releaseHeldMaintenanceMode(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  releaseClient: OperatorClient,
): Promise<MaintenanceReport | undefined> {
  flow.timeline?.enter("restore");
  const unowned = await findUnownedMigrationCheckpoints(
    releaseClient,
    flow.migrationContext.workspaceId,
    restoration.checkpoints,
    "Leaving its table settings unchanged.",
  );
  for (const namespaceName of unowned.keys()) restoration.snapshots.delete(namespaceName);
  const [ownershipError, ...otherErrors] = unowned.values();
  for (const error of otherErrors) logger.warn(error.message);
  try {
    await restoreTables(flow, restoration, runLog, releaseClient);
  } catch (restorationError) {
    if (!ownershipError) throw restorationError;
    logger.warn(`Could not restore every TailorDB table: ${toError(restorationError).message}`);
  }
  if (ownershipError) throw ownershipError;
  return finishMaintenance(flow);
}

async function restoreAfterMigrations(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  outcome: MigrationOutcome,
): Promise<readonly RestrictedTables[]> {
  try {
    await restoreTables(flow, restoration, runLog, flow.client);
    return [];
  } catch (restorationError) {
    if (!outcome.failure) throw restorationError;
    const unrestored = readUnrestoredTables(restorationError);
    if (flow.phaseSettings.restricted) {
      warnTablesLeftRestricted(
        "Could not restore every TailorDB table after the migration failed.",
        unrestored,
        {
          namesUnknown: unrestored.every((entry) => entry.tables.length === 0),
          cause: restorationError,
        },
      );
    } else {
      logger.warn(
        `Could not restore every TailorDB table after the migration failed: ${toError(restorationError).message}`,
      );
    }
    logger.log("The original migration error is reported below.");
    if (restorationError instanceof Error) {
      outcome.restorationFailures.restoration = restorationError;
    }
    return unrestored;
  }
}

function warnIncompleteRollbacks(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
  unrestored: readonly RestrictedTables[],
): void {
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
    if (permissions.length > 0) {
      logger.warn(
        `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} was not rolled back completely. GraphQL permissions needing manual repair in namespace '${migration.namespace}': ${permissions.join(", ")}.`,
      );
      logger.log(
        "Check the GraphQL permission of these tables in the workspace and set it back by hand.",
      );
    }
    const remaining = tables.filter((tableName) => !lifted.has(tableName));
    if (remaining.length === 0) continue;
    if (!flow.phaseSettings.restricted) {
      logger.warn(
        `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} was not rolled back completely. Tables needing manual repair in namespace '${migration.namespace}': ${remaining.join(", ")}.`,
      );
      logger.log(ROLLBACK_LEFTOVER_RECOVERY);
      continue;
    }
    warnTablesLeftRestricted(
      `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} was not rolled back completely.`,
      [{ namespace: migration.namespace, tables: remaining }],
      { recovery: ROLLBACK_LEFTOVER_RECOVERY },
    );
  }
}

function finishMaintenance(flow: MigrationFlow): MaintenanceReport | undefined {
  if (!flow.timeline) return undefined;
  const report = flow.timeline.report([...flow.migratingNamespaces]);
  logger.info(formatMaintenanceSummary(report));
  return report;
}

function collectLocalDefinitionWrites(flow: MigrationFlow): LocalDefinitionWrites {
  const { changeSet, migrationContext } = flow;
  const { processedTables, migrationSnapshots } = flow.tracking;
  const creates = new Map<string, TailorDBChangeSet["type"]["creates"]>();
  const createKeys = new Set<string>();
  for (const create of changeSet.type.creates) {
    const namespaceName = create.request.namespaceName;
    const tableName = create.request.tailordbType?.name;
    if (!namespaceName || !tableName || !flow.migratingNamespaces.has(namespaceName)) continue;
    const key = namespacedTableKey(namespaceName, tableName);
    if (processedTables.created.has(key)) continue;
    creates.set(namespaceName, [...(creates.get(namespaceName) ?? []), create]);
    createKeys.add(key);
  }
  const updates = new Map<string, Record<string, TailorDBSnapshotType>>();
  for (const [namespaceName, lastMigration] of flow.pending.lastByNamespace) {
    const input = migrationContext.tailorDBInputs.find(
      (entry) => entry.namespace === namespaceName,
    );
    if (!input) continue;
    const settledTables = migrationSnapshots.load(lastMigration).tables;
    const manifest = (type: TailorDBSnapshotType) =>
      generateTailorDBTypeManifestFromSnapshot(type, {
        subscribed: migrationContext.executorUsedTables.has(namespaceName, type.name),
        namespaceGqlOperations: input.config.gqlOperations,
      });
    const differing = Object.entries(input.types).filter(([tableName, localType]) => {
      const key = namespacedTableKey(namespaceName, tableName);
      if (createKeys.has(key)) return false;
      const settledType = settledTables[tableName];
      if (settledType) {
        return !isRequestUnchanged(
          tailordbTypeComparison,
          { tailordbType: manifest(localType) },
          { tailordbType: create(TailorDBTypeSchema, manifest(settledType)) },
        );
      }
      return (
        processedTables.created.has(key) ||
        changeSet.type.updates.some(
          (update) => update.request.namespaceName === namespaceName && update.name === tableName,
        )
      );
    });
    if (differing.length > 0) updates.set(namespaceName, Object.fromEntries(differing));
  }
  return { creates, updates };
}

/**
 * Whether existing records refused a table update. The platform reports a unique index over
 * duplicated values as AlreadyExists.
 * @param error - Failure of the update
 * @returns True when the records refused it
 */
function isRefusedByRecords(error: unknown): boolean {
  return (
    (error instanceof ConnectError && error.code === Code.AlreadyExists) ||
    isRequiredFieldNullValuesError(error)
  );
}

interface FailedLocalDefinition {
  namespaceName: string;
  tableName: string;
  /** Tables created for local definitions before the failure, by namespace. */
  created: ReadonlyMap<string, readonly string[]>;
  refusedByRecords: boolean;
}

function localDefinitionError(
  flow: MigrationFlow,
  failed: FailedLocalDefinition,
  error: unknown,
): Error {
  const { namespaceName, tableName, refusedByRecords } = failed;
  const failure = toError(error);
  const lastMigration = assertDefined(
    flow.pending.lastByNamespace.get(namespaceName),
    "local definitions are written only to namespaces with pending migrations",
  );
  const created = [...failed.created].map(([namespace, tables]) => ({ namespace, tables }));
  const generateCommand = formatMigrationGenerateHint(flow.migrationContext.config.path);
  return withErrorDiagnostics(failure, {
    code: "MIGRATION_LOCAL_DEFINITIONS_FAILED",
    suggestion: [
      `The pending migrations completed, and the existing tables of namespace '${namespaceName}' keep the definitions of migration ${namespaceName}/${formatMigrationNumber(lastMigration.number)}.`,
      created.length > 0 &&
        `Tables created for their local definitions remain: ${created.map((entry) => `namespace '${entry.namespace}': ${entry.tables.join(", ")}`).join("; ")}.`,
      refusedByRecords &&
        `The local definition of table '${tableName}' conflicts with its existing records and is not in any migration: run ${generateCommand} to add it with a migration script that updates those records, then deploy again.`,
      getErrorDiagnostics(failure).suggestion,
      !refusedByRecords &&
        `Once the cause is fixed, deploy again to apply the local definition of table '${tableName}'.`,
    ]
      .filter(Boolean)
      .join(" "),
    context: { namespace: namespaceName, table: tableName, created },
  });
}

/**
 * Under --no-schema-check, apply the local definitions the pending migrations do not
 * include, once every migration has committed. Each migration writes its own snapshot so
 * its script sees the schema it was written for; the local definition is the final state.
 * Planned creates the migrations did not perform go first, so updates can refer to them.
 * Restoration then lifts maintenance mode onto these definitions instead of the last
 * migration's snapshot.
 * @param flow - Migration flow
 * @param restoration - What the tables return to, updated in place once every write succeeds
 * @returns The failure of a write, which leaves restoration at the last migration's snapshot
 */
async function applyLocalDefinitions(
  flow: MigrationFlow,
  restoration: RestorationState,
): Promise<MigrationFailure | undefined> {
  const { client, migrationContext, phaseSettings } = flow;
  if (!migrationContext.noSchemaCheck) return undefined;
  const { creates, updates } = collectLocalDefinitionWrites(flow);
  if (creates.size === 0 && updates.size === 0) return undefined;

  const created = new Map<string, string[]>();
  flow.timeline?.enter("postMigration");
  try {
    for (const [namespaceName, namespaceCreates] of creates) {
      for (const create of namespaceCreates) {
        const tableName = create.name;
        try {
          await client.createTailorDBType(create.request);
        } catch (error) {
          return {
            error: localDefinitionError(
              flow,
              { namespaceName, tableName, created, refusedByRecords: false },
              error,
            ),
          };
        }
        created.set(namespaceName, [...(created.get(namespaceName) ?? []), tableName]);
      }
    }
    for (const [namespaceName, tables] of updates) {
      for (const [tableName, localType] of Object.entries(tables)) {
        try {
          await client.updateTailorDBType({
            workspaceId: migrationContext.workspaceId,
            namespaceName,
            tailordbType: generateMigrationPhaseManifest(localType, namespaceName, phaseSettings),
          });
        } catch (error) {
          return {
            error: localDefinitionError(
              flow,
              { namespaceName, tableName, created, refusedByRecords: isRefusedByRecords(error) },
              error,
            ),
          };
        }
      }
    }
  } finally {
    flow.timeline?.enter("restore");
  }

  for (const [namespaceName, tables] of updates) {
    const snapshot = assertDefined(
      restoration.snapshots.get(namespaceName),
      "every migrating namespace that passed checkpoint verification has a snapshot to restore",
    );
    restoration.snapshots.set(namespaceName, {
      ...snapshot,
      tables: { ...snapshot.tables, ...tables },
    });
    const input = assertDefined(
      migrationContext.tailorDBInputs.find((entry) => entry.namespace === namespaceName),
      "local definitions come from the namespace's deploy input",
    );
    const settings = restoration.settings.get(namespaceName);
    if (!settings) continue;
    restoration.settings.set(
      namespaceName,
      new Map([
        ...settings,
        ...resolveMigrationSnapshotSettings(
          { ...snapshot, tables },
          input,
          migrationContext.executorUsedTables,
        ),
      ]),
    );
  }
  for (const namespaceName of flow.migratingNamespaces) {
    const tableNames = [
      ...(creates.get(namespaceName) ?? []).map((create) => create.name),
      ...Object.keys(updates.get(namespaceName) ?? {}),
    ].toSorted();
    if (tableNames.length === 0) continue;
    const lastMigration = assertDefined(
      flow.pending.lastByNamespace.get(namespaceName),
      "every migrating namespace has a last pending migration",
    );
    logger.info(
      `Applied local definitions that migration ${namespaceName}/${formatMigrationNumber(lastMigration.number)} does not include, after the pending migrations: ${tableNames.join(", ")}.`,
    );
  }
  return undefined;
}

async function applyDeferredGqlPermissions(
  flow: MigrationFlow,
  deferredKeys: ReadonlySet<string>,
): Promise<void> {
  const { client, changeSet } = flow;
  const { processedTables } = flow.tracking;
  const isDue = (entry: NamespacedEntry) => {
    const key = `${entry.request.namespaceName}/${entry.name}`;
    return (
      deferredKeys.has(key) ||
      (processedTables.gqlPermissionsRemovedByCleanup.has(key) &&
        !processedTables.gqlPermissionsProcessed.has(key))
    );
  };
  await Promise.all([
    ...changeSet.gqlPermission.creates
      .filter(isDue)
      .map((create) => client.createTailorDBGQLPermission(create.request)),
    ...changeSet.gqlPermission.updates
      .filter(isDue)
      .map((update) => client.updateTailorDBGQLPermission(update.request)),
  ]);
}

interface NamespacedDeletion {
  name: string;
  request: { namespaceName?: string | undefined };
}

function isDeleted(deleted: ReadonlySet<string>, del: NamespacedDeletion): boolean {
  return deleted.has(`${del.request.namespaceName}/${del.name}`);
}

type TableDeletion = TailorDBChangeSet["type"]["deletes"][number];

/**
 * Delete the planned GraphQL permissions and tables that no migration has deleted.
 * @param client - Operator client instance
 * @param changeSet - TailorDB change set
 * @param deletedResources - What this apply has deleted so far
 * @param onTableDeleted - Called once each table is deleted
 */
async function applyRemainingDeletions(
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
  deletedResources: DeletedResources,
  onTableDeleted: (del: TableDeletion) => void,
): Promise<void> {
  await Promise.all(
    changeSet.gqlPermission.deletes
      .filter((del) => !isDeleted(deletedResources.gqlPermissions, del))
      .filter((del) => !isRecreated(changeSet, del.request.namespaceName ?? "", del.name))
      .map((del) => client.deleteTailorDBGQLPermission(del.request)),
  );
  await awaitAllSettledOrThrow(
    changeSet.type.deletes
      .filter((del) => !isDeleted(deletedResources.types, del))
      .filter((del) => !isRecreated(changeSet, del.request.namespaceName ?? "", del.name))
      .map(async (del) => {
        await client.deleteTailorDBType(del.request);
        onTableDeleted(del);
      }),
  );
}

/**
 * Keep a deleted table out of the restore, which a held release runs after the deletion.
 * @param restoration - What the tables return to, updated in place
 * @param del - Deletion of the table
 */
function excludeFromRestoration(restoration: RestorationState, del: TableDeletion): void {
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

async function applyWithoutMigrations(
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
  migrationContext: TailorDBPlanResult["context"],
  deletedResources: DeletedResources,
): Promise<void> {
  await executeServicesCreation(client, changeSet);

  // Tables. An unchanged table still gets its labels written, because its
  // dependency records can change while its schema does not.
  try {
    for (const create of changeSet.type.creates) {
      await client.createTailorDBType(create.request);
      await writeMetadataLabels(client, create.metaRequest);
    }
    for (const update of changeSet.type.updates) {
      await client.updateTailorDBType(update.request);
      await writeMetadataLabels(client, update.metaRequest);
    }
    await Promise.all(
      changeSet.type.unchanged.flatMap((entry) =>
        entry.metaRequest ? [writeMetadataLabels(client, entry.metaRequest)] : [],
      ),
    );
  } catch (error) {
    handleOptionalToRequiredError(error, optionalToRequiredSuggestion(migrationContext));
  }

  // GQLPermissions
  await Promise.all([
    ...changeSet.gqlPermission.creates.map((create) =>
      client.createTailorDBGQLPermission(create.request),
    ),
    ...changeSet.gqlPermission.updates.map((update) =>
      client.updateTailorDBGQLPermission(update.request),
    ),
  ]);

  await applyRemainingDeletions(client, changeSet, deletedResources, () => {});
}

/**
 * Create and update the services and write their metadata labels
 * @param {OperatorClient} client - Operator client instance
 * @param {TailorDBChangeSet} changeSet - TailorDB change set
 * @returns {Promise<void>} Promise that resolves when services are created
 */
async function executeServicesCreation(
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
): Promise<void> {
  await Promise.all([
    ...changeSet.service.creates.map(async (create) => {
      await client.createTailorDBService(create.request);
      await writeMetadataLabels(client, create.metaRequest);
    }),
    ...changeSet.service.updates.map((update) => writeMetadataLabels(client, update.metaRequest)),
    ...writeLabelRefreshes(client, changeSet.service.unchanged),
  ]);
}
