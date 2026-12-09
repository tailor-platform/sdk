import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import * as path from "pathe";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError, toError } from "#/cli/errors/errors";
import { type OperatorClient } from "#/cli/platform/client";
import { resolveStaticWebsiteUrlsInEnv } from "#/cli/services/static-website-urls";
import {
  getNamespacesWithMigrations,
  type NamespaceWithMigrations,
} from "#/cli/tailordb/migrate/config";
import { captureMigrationFileState } from "#/cli/tailordb/migrate/file-state";
import {
  formatMigrationGenerateHint,
  formatNamespaceMigrationHint,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import {
  describeMigrationCheckpoint,
  fetchRemoteMigrationState,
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
import { generateTailorDBTypeManifestFromSnapshot } from "#/cli/tailordb/migrate/snapshot-manifest";
import {
  handleOptionalToRequiredError,
  isRequiredFieldNullValuesError,
} from "#/cli/tailordb/migrate/types";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { isRequestUnchanged } from "../compare";
import { resourceTrn, writeLabelRefreshes, writeMetadataLabels } from "../label";
import { tailordbTypeComparison } from "./compare";
import {
  clearMigrationInProgress,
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
  generateMigrationPhaseManifest,
  namespacedTableKey,
  type MigrationPhaseSettings,
  resolveMigrationSnapshotSettings,
  type RestrictedTables,
} from "./migration-execution";
import {
  deployCommandContext,
  type MigrationFlowInput,
  type MigrationFlow,
  type RestorationState,
  type MigrationRunLog,
  type MigrationFailure,
  type MigrationAttempt,
  migrationWithEarlierPrePhase,
} from "./migration-flow";
import { runPreMigrationPhase, runPostMigrationPhase } from "./migration-phases";
import {
  indexPendingMigrations,
  loadPreMigrationSnapshots,
  releaseRecordedMaintenanceModes,
  applyChangesBeforeMigrations,
  optionalToRequiredSuggestion,
} from "./migration-preparation";
import {
  clearRecordAfterRelease,
  verifyRestorationCheckpoints,
  keepPartialMigrationsRestricted,
  releaseHeldMaintenanceMode,
  restoreAfterMigrations,
  warnIncompleteRollbacks,
  finishMaintenance,
  excludeFromRestoration,
} from "./migration-restoration";
import { assertMigrationSkipSteps, selectSkipStepsOfNamespaces } from "./migration-skip-steps";
import { MaintenanceTimeline, type MaintenanceReport } from "./migration-timing";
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

interface MigrationApplyInput extends MigrationFlowInput {
  /** Set only when a `"deploy"` maintenance mode is held for the caller to release. */
  holdMaintenanceMode: ApplyTailorDBOptions["holdMaintenanceMode"];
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
