import * as path from "pathe";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { type OperatorClient } from "#/cli/platform/client";
import { endedDeployLock } from "#/cli/platform/deploy-lock";
import { resolveStaticWebsiteUrlsInEnv } from "#/cli/services/static-website-urls";
import {
  getNamespacesWithMigrations,
  type NamespaceWithMigrations,
} from "#/cli/tailordb/migrate/config";
import { captureMigrationFileState } from "#/cli/tailordb/migrate/file-state";
import {
  formatNamespaceMigrationHint,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import {
  describeMigrationCheckpoint,
  fetchRemoteMigrationState,
  isCheckpointStillOwned,
} from "#/cli/tailordb/migrate/remote-state";
import { locateRemoteCheckpoint } from "#/cli/tailordb/migrate/schema-checks";
import { usesStepRunner } from "#/cli/tailordb/migrate/script-form";
import {
  reconstructSnapshotFromMigrations,
  formatMigrationNumber,
  getLatestMigrationNumber,
  getMigrationFiles,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import { handlePreconditionViolation } from "#/cli/tailordb/migrate/types";
import { assertDefined } from "#/utils/assert";
import { resourceTrn, writeLabelRefreshes, writeMetadataLabels } from "../label";
import { reportDeployProgress } from "../progress";
import { deployStep } from "../signal";
import {
  clearMigrationInProgress,
  recordMigrationPrePhase,
  removeRunResources,
  resolveMigrationMachineUsers,
  updateMigrationLabel,
  type MigrationContext,
  type MigrationMachineUsers,
} from "./migration";
import { commitMigration } from "./migration-commit";
import {
  applyMigrationRestrictions,
  captureMigrationRestrictionState,
  createApplyTracking,
  type DeletedResources,
  liveTablesOf,
  type MigrationPhaseSettings,
  type RestrictedTables,
  warnRecordEventsNotPublished,
} from "./migration-execution";
import {
  deployCommandContext,
  type MigrationFlowInput,
  type MigrationFlow,
  type RestorationState,
  type MigrationRunLog,
  type MigrationFailure,
  type MigrationAttempt,
  type PreviousFunctions,
  migrationWithEarlierPrePhase,
  updateTable,
} from "./migration-flow";
import { applyLocalDefinitions, applyDeferredGqlPermissions } from "./migration-local-definitions";
import { runPreMigrationPhase, runPostMigrationPhase } from "./migration-phases";
import {
  indexPendingMigrations,
  loadPreMigrationSnapshots,
  releaseRecordedMaintenanceModes,
  applyChangesBeforeMigrations,
  preconditionViolationSuggestions,
  schemasAtDeployStart,
  settingsAtCheckpoint,
  withDiffsForResume,
} from "./migration-preparation";
import {
  clearRecordAfterRelease,
  settlePrePhaseRecords,
  verifyRestorationCheckpoints,
  keepPartialMigrationsRestricted,
  releaseHeldMaintenanceMode,
  restoreAfterMigrations,
  warnIncompleteRollbacks,
  finishMaintenance,
  excludeFromRestoration,
} from "./migration-restoration";
import { restoreUnreachedCheckpointPermissions } from "./migration-rollback";
import { assertMigrationSkipSteps, selectSkipStepsOfNamespaces } from "./migration-skip-steps";
import { MaintenanceTimeline, type MaintenanceReport } from "./migration-timing";
import {
  migrationFileStatesEqual,
  validateAndDetectMigrations,
  type ValidateAndDetectResult,
} from "./migration-validation";
import {
  isRecreated,
  plansTable,
  type planTailorDB,
  recreatedTablesOf,
  type TailorDBChangeSet,
  type TailorDBPlanResult,
} from "./plan";
import {
  deletePlannedTables,
  clearCleanupRecord,
  applyRemainingDeletions,
} from "./table-deletions";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";
import type { ApplyPhase } from "../types";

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
      if (remoteState.prePhaseMigration === null) {
        await recordMigrationPrePhase(client, workspaceId, namespace, targetVersion);
      }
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
      reportWarning({
        type: "migrationCheckpointOutsideHistory",
        message:
          `Migration checkpoint of namespace ${namespace} is ${describeMigrationCheckpoint(currentVersion)}, which is not in the local migration history, so it was left unchanged. ` +
          `Run ${formatNamespaceMigrationHint({ ...commandContext, subcommand: ["status"], namespace })} to compare.`,
        context: { namespace, remoteCheckpoint: currentVersion },
      });
      continue;
    }
    await updateMigrationLabel(
      client,
      workspaceId,
      namespace,
      targetVersion,
      historyId ?? undefined,
    );
    reportDeployProgress({
      type: "migrationLabelReconciled",
      namespace,
      migrationNumber: targetVersion,
      ...(remoteState ? { previousMigrationNumber: currentVersion } : {}),
    });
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
    awaitedRuns: migrationContext.awaitedMigrationRuns,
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
    commandContext: deployCommandContext(context),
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
 * Whether namespaces with pending migrations still record what they did when the deploy planned,
 * apart from what the deploy itself settles before it runs a migration. If not, another deploy may
 * be migrating them.
 * @param client - Operator client instance
 * @param result - Planned TailorDB changes
 * @param namespaces - Namespaces to check, none of whose migrations ran
 * @returns False when a record changed
 */
export async function isMigrationStateAsPlanned(
  client: OperatorClient,
  result: TailorDBPlanResult,
  namespaces: ReadonlySet<string>,
): Promise<boolean> {
  const { context } = result;
  for (const namespace of new Set(context.pendingMigrations.map((m) => m.namespace))) {
    if (!namespaces.has(namespace)) continue;
    const state = await fetchRemoteMigrationState(
      client,
      resourceTrn(context.workspaceId, "tailordb", namespace),
    );
    const repair = context.checkpointRepairs.find((entry) => entry.namespace === namespace);
    const ownsCheckpoint = [
      context.checkpoints.get(namespace),
      repair && { number: repair.from, historyId: repair.fromHistoryId },
    ].some((checkpoint) => checkpoint && isCheckpointStillOwned(state, checkpoint));
    const running = state.inProgress?.number;
    const ownsRecord =
      !state.inProgressInvalid &&
      (running === context.inProgressMigrations[namespace]?.number ||
        (running !== undefined && running <= (state.number ?? -1)));
    if (!ownsCheckpoint || !ownsRecord) return false;
  }
  return true;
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
  /** The code the config's functions had before this deploy, to bring back when a migration fails. */
  previousFunctions?: PreviousFunctions | undefined;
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
    liveTables: undefined,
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
    reportDeployProgress({
      type: "migrationCheckpointReset",
      namespace: repair.namespace,
      previousMigrationNumber: repair.from,
    });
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
      previousFunctions: options.previousFunctions,
    });
  } else {
    await applyWithoutMigrations(
      client,
      changeSet,
      migrationContext,
      tracking.deletedResources,
      options.previousFunctions,
    );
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

interface MigrationApplyInput extends MigrationFlowInput {
  /** Set only when a `"deploy"` maintenance mode is held for the caller to release. */
  holdMaintenanceMode: ApplyTailorDBOptions["holdMaintenanceMode"];
}

async function applyWithMigrations(
  input: MigrationApplyInput,
): Promise<MaintenanceReport | undefined> {
  const { holdMaintenanceMode, ...flowInput } = input;
  const { client, changeSet, migrationContext, phaseSettings, tracking } = input;
  // Migration flow: Execute each migration sequentially (pre -> script -> post)
  // This ensures intermediate states are properly handled when scripts depend on them

  const migratingNamespaces = new Set(input.validation.pendingMigrations.map((m) => m.namespace));
  const restrictionState = await captureMigrationRestrictionState(
    client,
    migrationContext.workspaceId,
    migratingNamespaces,
  );
  const liveTables = liveTablesOf(restrictionState);
  const validation = withDiffsForResume(input.validation, restrictionState);

  // Create/update services once at the beginning (services don't need per-migration handling)
  await executeServicesCreation(client, changeSet);

  const pending = indexPendingMigrations(validation.pendingMigrations, tracking.migrationSnapshots);
  const preMigrationSnapshots = loadPreMigrationSnapshots(pending.firstByNamespace);
  const flow: MigrationFlow = {
    ...flowInput,
    phaseSettings: { ...phaseSettings, liveTables },
    validation,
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
    reportDeployProgress({
      type: "dataMigrationsStarted",
      count: flow.migrationsRequiringScripts.length,
    });
  }

  const restoration: RestorationState = {
    snapshots: new Map(flow.preMigrationSnapshots),
    settings: settingsAtCheckpoint(flow),
    liveTables,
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
  for (const migration of runLog.partial.values()) flow.previousFunctions?.migrated(migration);

  flow.timeline?.enter("restore");
  const verified = await verifyRestorationCheckpoints(flow, restoration, runLog, runFailure);
  if (runFailure && !endedDeployLock())
    await restoreUnreachedCheckpointPermissions(flow, restoration, runLog);
  const { restorationFailures } = verified;
  const failure = verified.failure ?? (await applyLocalDefinitions(flow, restoration));
  keepPartialMigrationsRestricted(flow, restoration, runLog);
  if (!failure) restoration.liveTables = undefined;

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
  if (failure && !endedDeployLock() && Object.keys(restorationFailures).length === 0) {
    await settlePrePhaseRecords(flow, restoration, runLog, unrestored);
  }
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
  await applyRemainingDeletions(
    client,
    changeSet,
    tracking.deletedResources,
    flow.previousFunctions,
    (del) => excludeFromRestoration(restoration, del),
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

async function runPendingMigrations(
  flow: MigrationFlow,
  restoration: RestorationState,
  runLog: MigrationRunLog,
): Promise<MigrationFailure | undefined> {
  const { client, migrationContext } = flow;
  try {
    for (const migration of flow.pending.firstByNamespace.values()) {
      await recordMigrationPrePhase(
        client,
        migrationContext.workspaceId,
        migration.namespace,
        migration.number,
      );
    }
    flow.timeline?.enter("restrict");
    // A committed checkpoint drops its migration from the next run's pending set.
    if (flow.phaseSettings.restricted) {
      warnRecordEventsNotPublished(
        flow.settingsBeforeMaintenanceMode,
        migrationContext.config.maintenanceMode === "deploy",
      );
      await applyMigrationRestrictions(
        client,
        schemasAtDeployStart(flow),
        flow.restrictionState,
        migrationContext.tailorDBInputs,
        migrationContext.executorUsedTables,
        migrationContext.workspaceId,
        flow.phaseSettings.liveTables,
      );
    }
    for (const migration of flow.validation.pendingMigrations) {
      await deployStep(() => runMigration(flow, migration, restoration, runLog));
    }

    if (flow.migrationsRequiringScripts.length > 0) {
      reportDeployProgress({
        type: "dataMigrationsCompleted",
        count: flow.migrationsRequiringScripts.length,
      });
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
  flow.previousFunctions?.migrated(migration);
  await commitMigration(flow, attempt, restoration, runLog);
}

async function applyWithoutMigrations(
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
  migrationContext: TailorDBPlanResult["context"],
  deletedResources: DeletedResources,
  previousFunctions: PreviousFunctions | undefined,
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
      await updateTable(client, update, previousFunctions);
      await writeMetadataLabels(client, update.metaRequest);
    }
    await Promise.all(
      changeSet.type.unchanged.flatMap((entry) =>
        entry.metaRequest ? [writeMetadataLabels(client, entry.metaRequest)] : [],
      ),
    );
  } catch (error) {
    handlePreconditionViolation(error, preconditionViolationSuggestions(migrationContext));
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

  await applyRemainingDeletions(client, changeSet, deletedResources, previousFunctions, () => {});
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
