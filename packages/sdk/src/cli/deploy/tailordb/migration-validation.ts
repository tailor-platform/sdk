import * as path from "pathe";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import {
  getNamespacesWithMigrations,
  type NamespaceWithMigrations,
} from "#/cli/tailordb/migrate/config";
import { captureMigrationFileState } from "#/cli/tailordb/migrate/file-state";
import {
  formatMigrationGenerateHint,
  migrationCommandContext,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import { decideMigrationRecovery } from "#/cli/tailordb/migrate/recovery-decision";
import {
  COMPLETED_STEPS_ON_RESUME,
  describeInProgressWayOut,
  describeMainRunSettlement,
  formatMigrationResolveHint,
  migrationResolveArgs,
  type ExpectedMigrationCheckpoint,
  type RemoteMigrationState,
} from "#/cli/tailordb/migrate/remote-state";
import {
  checkMigrationDiffs,
  formatMigrationCheckResults,
  formatRemoteVerificationResults,
  locateRemoteCheckpoint,
  logRebaselinePendingGuidance,
  remoteDriftGuidance,
  missingCheckpointRecoveryHints,
  unsetCheckpointDriftHints,
  verifyRemoteSchema,
  type CheckpointRecoveryInput,
  type TailorDBDeployInput,
} from "#/cli/tailordb/migrate/schema-checks";
import { ignoredStepsWarning } from "#/cli/tailordb/migrate/script-form";
import {
  reconstructSnapshotFromMigrations,
  assertValidMigrationFiles,
  formatMigrationNumber,
  type RebaselineMarker,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { reportDeployProgress } from "../progress";
import { detectPendingMigrations } from "./migration";
import {
  formatMigrationExecutionsHint,
  migrationWorkflowResourceName,
  readMigrationRunStatus,
  settlingResolution,
  type MigrationRunStatus,
} from "./migration-workflow";
import type { OperatorClient } from "#/cli/platform/client";
import type { ServiceSettings } from "#/cli/services/application";
import type {
  InProgressMigration,
  MigrationCheckpointRepair,
  MigrationInProgress,
  PendingMigration,
} from "#/cli/tailordb/migrate/types";
import type { JsonValue } from "type-fest";

export type ValidateAndDetectResult = {
  /** Script sources recorded by each namespace's migration history. */
  checkedScriptSources?: ReadonlyMap<string, Record<string, TailorDBSnapshotType>>;
  pendingMigrations: PendingMigration[];
  checkpointRepairs: MigrationCheckpointRepair[];
  namespacesWithMigrations: NamespaceWithMigrations[];
  migrationFileState: Record<string, string>;
  migrationHistoryIds: Record<string, string | null>;
  /** Checkpoint each namespace had when validated, or is confirmed to be repaired to, by namespace. */
  checkpoints: ReadonlyMap<string, ExpectedMigrationCheckpoint>;
  /** Migrations an earlier deploy left partially applied, by namespace. */
  inProgressMigrations: Record<string, MigrationInProgress>;
  /** In-progress records naming a migration whose checkpoint is already committed. */
  staleInProgress: StaleMigrationInProgress[];
  /**
   * Checkpoint named by each namespace's record of a maintenance mode a deploy has not lifted, or
   * the checkpoint it is confirmed to be repaired to.
   */
  maintenanceModeCheckpoints: Record<string, number>;
  /**
   * Tables to delete in each namespace that records unfinished deletions of its checkpoint's
   * migration; `tableNames` is empty when none of them remain.
   */
  unfinishedRemovals: ReadonlyMap<string, UnfinishedRemoval>;
  /**
   * Migration whose Pre-phase schema or maintenance mode an earlier deploy left in place without
   * recording it as in progress, by namespace.
   */
  interruptedMigrations: Record<string, number>;
  /** Set when the remote schema was not compared with the migration history. */
  schemaCheckSkipped?: true;
};

interface StaleMigrationInProgress {
  namespace: string;
  migrationNumber: number;
}

interface UnfinishedRemoval {
  /** The checkpoint's migration, which removed the tables. */
  migrationNumber: number;
  tableNames: readonly string[];
}

interface InProgressValidation {
  inProgressMigrations: Record<string, MigrationInProgress>;
  staleInProgress: StaleMigrationInProgress[];
}

export function migrationFileStatesEqual(
  planned: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): boolean {
  const plannedNamespaces = Object.keys(planned).toSorted();
  const currentNamespaces = Object.keys(current).toSorted();
  return (
    plannedNamespaces.length === currentNamespaces.length &&
    plannedNamespaces.every(
      (namespace, index) =>
        namespace === currentNamespaces[index] && planned[namespace] === current[namespace],
    )
  );
}

const RUN_STATUS_DESCRIPTIONS: Record<MigrationRunStatus, string> = {
  running: "its run is still running",
  succeeded: "its run succeeded",
  failed: "its run failed",
  canceled: "its run was canceled",
  not_started: "its run did not start",
  unknown: "whether its run succeeded could not be confirmed",
};

/**
 * Refuse to deploy while a namespace's in-progress record cannot be read, does not follow the
 * checkpoint, or names a `main` run that is not settled, naming the way to settle it that fits how
 * the run stands. Run before reporting a schema drift, whose remedies such a record refuses.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 * @param state - Checkpoint and in-progress record of the namespace
 * @param commandContext - Config and workspace selection of the deploy, kept in the suggested commands
 */
async function assertRecordContinuable(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  state: RemoteMigrationState,
  commandContext: MigrationCommandContext,
): Promise<void> {
  if (state.inProgressInvalid) throw inProgressRecordUnreadableError(namespace);
  const record = state.inProgress;
  const { deploy, settle } = decideMigrationRecovery(state);
  if (!record || deploy === "accepted") return;
  if (settle === "detached") {
    const checkpoint = state.number ?? 0;
    throw CLIError({
      code: "MIGRATION_IN_PROGRESS_INVALID",
      message: `Migration ${namespace}/${formatMigrationNumber(record.number)} is in progress, but the migration after checkpoint ${formatMigrationNumber(checkpoint)} is ${formatMigrationNumber(checkpoint + 1)}.`,
      suggestion: describeInProgressWayOut(state, namespace, commandContext),
    });
  }
  const runStatus = await readMigrationRunStatus(client, workspaceId, namespace, record);
  const migrationLabel = `${namespace}/${formatMigrationNumber(record.number)}`;
  const workflowName = migrationWorkflowResourceName(namespace, record.number);
  const executionsHint = formatMigrationExecutionsHint(namespace, record.number, commandContext);
  const resolution = settlingResolution(runStatus);
  const suggestion =
    resolution === "complete"
      ? `Run ${formatMigrationResolveHint(resolution, namespace, commandContext)} to apply the migration's schema without running its script again, then deploy again.`
      : resolution === "rollback"
        ? `Run ${formatMigrationResolveHint(resolution, namespace, commandContext)} to return to migration ${formatMigrationNumber(record.number - 1)}, then deploy again to run the migration again.`
        : runStatus === "running"
          ? `Wait until ${executionsHint} shows that the run finished, then deploy again to see how to settle it.`
          : `Check the run with ${executionsHint}. ${describeMainRunSettlement(namespace, commandContext)}`;
  throw CLIError({
    code: "MIGRATION_OUTCOME_UNSETTLED",
    message: `An earlier deploy did not settle the run of migration ${migrationLabel}: ${RUN_STATUS_DESCRIPTIONS[runStatus]}.`,
    suggestion,
    ...(resolution
      ? {
          next: {
            command: "tailor",
            args: migrationResolveArgs(resolution, namespace, commandContext),
          },
        }
      : {}),
    context: {
      namespace,
      migrationNumber: record.number,
      workflowName,
      ...(record.executionId ? { executionId: record.executionId } : {}),
      runStatus,
    },
  });
}

function inProgressRecordUnreadableError(namespace: string): CLIError {
  return CLIError({
    code: "MIGRATION_IN_PROGRESS_INVALID",
    message: `The in-progress migration recorded for namespace "${namespace}" cannot be read.`,
    suggestion:
      "The namespace metadata was edited outside the SDK. Restore the in-progress labels it recorded before deploying again.",
  });
}

/**
 * The error a deploy stops with for the in-progress record of a namespace whose checkpoint it
 * would reset to `0000`, before any other check of that record.
 * @param namespace - TailorDB namespace
 * @param state - In-progress record of the namespace
 * @returns The error, or `undefined` when the namespace records no migration in progress
 */
export function checkpointRepairInProgressConflict(
  namespace: string,
  state: Pick<RemoteMigrationState, "inProgress" | "inProgressInvalid">,
): CLIError | undefined {
  if (state.inProgressInvalid) return inProgressRecordUnreadableError(namespace);
  if (!state.inProgress) return undefined;
  return CLIError({
    code: "MIGRATION_IN_PROGRESS_CONFLICT",
    message: `A migration is in progress in namespace "${namespace}", so its checkpoint cannot be repaired.`,
    suggestion:
      "From a checkout of the migration history that started the migration, run 'tailor deploy' first, which finishes a multi-step migration and removes the record of a migration the checkpoint already covers, or settle any other migration with 'tailor tailordb migration resolve'.",
  });
}

export interface MigrationInProgressCheck {
  client: OperatorClient;
  workspaceId: string;
  namespace: string;
  /** Checkpoint and in-progress record of the namespace. */
  state: RemoteMigrationState;
  /** The namespace's first pending migration, if any. */
  next: Pick<PendingMigration, "number" | "scriptForm"> | undefined;
  /** Config and workspace selection of the command, kept in the suggested commands. */
  commandContext: MigrationCommandContext;
}

/** What a deploy does with a namespace's in-progress record. */
export type MigrationInProgressOutcome =
  | { kind: "none" }
  | { kind: "stale"; migrationNumber: number }
  | { kind: "resume"; inProgress: MigrationInProgress };

/**
 * Check what an earlier deploy recorded as in progress in one namespace against its checkpoint and
 * its next pending migration, so a deploy never resumes the wrong migration nor runs a `main`
 * script whose earlier run is not settled.
 * @param check - The namespace's state and next pending migration
 * @returns What a deploy does with the record
 */
export async function checkMigrationInProgress(
  check: MigrationInProgressCheck,
): Promise<MigrationInProgressOutcome> {
  const { client, workspaceId, namespace, state, next, commandContext } = check;
  await assertRecordContinuable(client, workspaceId, namespace, state, commandContext);
  const inProgress = state.inProgress;
  if (!inProgress) return { kind: "none" };
  if (decideMigrationRecovery(state).settle === "notInProgress") {
    return { kind: "stale", migrationNumber: inProgress.number };
  }
  const migrationLabel = `${namespace}/${formatMigrationNumber(inProgress.number)}`;
  if (next?.number !== inProgress.number) {
    throw CLIError({
      code: "MIGRATION_IN_PROGRESS_INVALID",
      message: `Migration ${migrationLabel} is in progress, but the next pending migration is ${
        next ? formatMigrationNumber(next.number) : "none"
      }.`,
      suggestion:
        "Deploy the migration history that started the migration and let it complete first.",
    });
  }
  if (next.scriptForm?.kind !== "steps") {
    throw CLIError({
      code: "MIGRATION_IN_PROGRESS_INVALID",
      message: `Migration ${migrationLabel} was partially applied by its steps, but its migrate.ts no longer exports \`steps\`.`,
      suggestion: `Keep the migration as \`steps\` so the deploy can finish it; ${COMPLETED_STEPS_ON_RESUME}.`,
    });
  }
  return { kind: "resume", inProgress };
}

/**
 * Validate what earlier deploys recorded as in progress against the remote
 * checkpoint and the local migrations. Runs even when schema checks are skipped.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param remoteStates - Remote migration state of each namespace whose checkpoint is not being repaired
 * @param repairedStates - Remote migration state of each namespace whose checkpoint is being repaired
 * @param pendingMigrations - Pending migrations, sorted by namespace and number
 * @param commandContext - Config and workspace selection of the deploy, kept in the suggested commands
 * @returns In-progress migrations to resume and stale records to clear
 */
async function validateMigrationsInProgress(
  client: OperatorClient,
  workspaceId: string,
  remoteStates: ReadonlyMap<string, RemoteMigrationState>,
  repairedStates: ReadonlyMap<string, RemoteMigrationState>,
  pendingMigrations: readonly PendingMigration[],
  commandContext: MigrationCommandContext,
): Promise<InProgressValidation> {
  for (const [namespace, state] of repairedStates) {
    const conflict = checkpointRepairInProgressConflict(namespace, state);
    if (conflict) throw conflict;
  }

  const result: InProgressValidation = { inProgressMigrations: {}, staleInProgress: [] };
  for (const [namespace, state] of remoteStates) {
    const outcome = await checkMigrationInProgress({
      client,
      workspaceId,
      namespace,
      state,
      next: pendingMigrations.find((migration) => migration.namespace === namespace),
      commandContext,
    });
    if (outcome.kind === "stale") {
      result.staleInProgress.push({ namespace, migrationNumber: outcome.migrationNumber });
    }
    if (outcome.kind === "resume") result.inProgressMigrations[namespace] = outcome.inProgress;
  }
  return result;
}

function jsonValue(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Refuse to deploy while a namespace's remote migration checkpoint is not in its local migration
 * history. Only `tailordb migration sync` moves such a checkpoint.
 * @param missing - Namespaces whose checkpoint is not in the local migration history
 * @param commandContext - Config and workspace selection of the deploy, kept in the suggested commands
 */
function assertCheckpointsInLocalHistory(
  missing: readonly CheckpointRecoveryInput[],
  commandContext: MigrationCommandContext,
): void {
  if (missing.length === 0) return;
  logger.error("Remote migration checkpoint is not in the local migration history:");
  for (const result of missing) {
    logger.log(`  ${result.namespace}: ${formatMigrationNumber(result.remoteMigrationNumber)}`);
  }
  logger.newline();
  logRebaselinePendingGuidance(missing);

  throw CLIError({
    code: "MIGRATION_CHECKPOINT_UNKNOWN",
    message: "Remote migration checkpoint verification failed",
    suggestion: [
      ...missingCheckpointRecoveryHints(missing, commandContext),
      ...(missing.some((result) => result.rebaselinePending)
        ? [
            "For a namespace that fell behind before 'migration rebaseline' ran: restore the migrations/ directory from the commit before the rebaseline, deploy with it until the checkpoint reaches the migration that `replacedLatestMigration` names, running the migrate.ts scripts it still needs, then deploy again with the current migration files.",
          ]
        : []),
    ].join("\n"),
    context: {
      namespaces: missing.map(
        ({
          namespace,
          remoteMigrationNumber,
          rebaselinePending,
          localLatestMigration,
          historyIdMismatch,
        }) => ({
          namespace,
          remoteCheckpoint: remoteMigrationNumber,
          localLatestMigration,
          historyIdMismatch,
          ...(rebaselinePending && {
            replacedLatestMigration: rebaselinePending.replacedLatestMigration,
          }),
        }),
      ),
    },
  });
}

/**
 * Validate migration files and detect pending migrations
 * @param {OperatorClient} client - Operator client instance
 * @param {string} workspaceId - Workspace ID
 * @param {ReadonlyMap<string, Record<string, TailorDBSnapshotType>>} typesByNamespace - Tables by namespace
 * @param {ServiceSettings} config - Settings of the config the namespaces belong to
 * @param {boolean} noSchemaCheck - Whether to skip schema diff check
 * @param {ReadonlyArray<TailorDBDeployInput>} tailorDBInputs - Deploy inputs for namespace defaults
 * @param {string | undefined} migrationRecoveryProfile - Profile of the deploy, kept in the suggested commands
 * @returns {Promise<ValidateAndDetectResult>} Pending migrations and namespaces that have migration directories configured
 */
export async function validateAndDetectMigrations(
  client: OperatorClient,
  workspaceId: string,
  typesByNamespace: ReadonlyMap<string, Record<string, TailorDBSnapshotType>>,
  config: ServiceSettings,
  noSchemaCheck: boolean,
  tailorDBInputs: ReadonlyArray<TailorDBDeployInput>,
  migrationRecoveryProfile: string | undefined,
): Promise<ValidateAndDetectResult> {
  const configDir = path.dirname(config.path);
  const commandContext = migrationCommandContext({
    workspaceId,
    profile: migrationRecoveryProfile,
    configPath: config.path,
  });
  const namespacesWithMigrations = getNamespacesWithMigrations(config, configDir);
  const migrationsDirs = new Map(
    namespacesWithMigrations.map(({ namespace, migrationsDir }) => [namespace, migrationsDir]),
  );
  let pendingMigrations: PendingMigration[] = [];
  let checkpointRepairs: MigrationCheckpointRepair[] = [];
  let inProgress: InProgressValidation = { inProgressMigrations: {}, staleInProgress: [] };
  const repairedStates = new Map<string, RemoteMigrationState>();
  const migrationHistoryIds = Object.create(null) as Record<string, string | null>;
  const checkedScriptSources = new Map<string, Record<string, TailorDBSnapshotType>>();
  const rebaselines = new Map<string, RebaselineMarker | undefined>();
  const checkpoints = new Map<string, ExpectedMigrationCheckpoint>();
  const maintenanceModeCheckpoints = Object.create(null) as Record<string, number>;
  const unfinishedRemovals = new Map<string, UnfinishedRemoval>();
  const interruptedMigrations = Object.create(null) as Record<string, number>;

  if (namespacesWithMigrations.length > 0) {
    // Validate migration file integrity (sequential numbers, no gaps, no duplicates)
    for (const { namespace, migrationsDir } of namespacesWithMigrations) {
      assertValidMigrationFiles(migrationsDir, namespace, config.path);
      const snapshot = reconstructSnapshotFromMigrations(migrationsDir);
      if (snapshot) checkedScriptSources.set(namespace, snapshot.tables);
      const rebaseline = snapshot?.rebaseline;
      rebaselines.set(namespace, rebaseline);
      migrationHistoryIds[namespace] = rebaseline?.historyId ?? null;
    }

    // Check for schema diffs if not skipped
    if (!noSchemaCheck) {
      // 1. Check local tables vs local snapshot (existing check)
      const migrationResults = await checkMigrationDiffs(
        typesByNamespace,
        namespacesWithMigrations,
      );
      const hasDiffs = migrationResults.some((r) => r.hasDiff);

      if (hasDiffs) {
        logger.error("Schema changes detected that are not in migration files:");
        logger.log(formatMigrationCheckResults(migrationResults));
        logger.newline();
        throw CLIError({
          code: "MIGRATION_SCHEMA_CHECK_FAILED",
          message: "Schema migration check failed",
          suggestion: `Run ${formatMigrationGenerateHint(config.path)} to create migration files.`,
          context: {
            namespaces: migrationResults
              .filter((result) => result.hasDiff)
              .map(({ namespace, diff }) =>
                diff ? { namespace, diff: jsonValue(diff) } : { namespace, snapshotMissing: true },
              ),
          },
        });
      }

      // 2. Check remote schema vs local snapshot (new check)
      const verifiedStates = new Map<string, RemoteMigrationState>();
      const remoteVerificationResults = await verifyRemoteSchema(
        client,
        workspaceId,
        namespacesWithMigrations,
        config,
        tailorDBInputs,
        {
          acceptUnfinishedRemovals: true,
          acceptInterruptedMigration: true,
          remoteStates: verifiedStates,
        },
      );
      checkpointRepairs = remoteVerificationResults.flatMap((result) =>
        result.checkpointRepair
          ? [{ namespace: result.namespace, ...result.checkpointRepair }]
          : [],
      );
      for (const { namespace } of checkpointRepairs) {
        repairedStates.set(
          namespace,
          assertDefined(verifiedStates.get(namespace), "the verification read every namespace"),
        );
      }
      assertCheckpointsInLocalHistory(
        remoteVerificationResults.flatMap((result) =>
          result.checkpointMissingLocal
            ? [
                {
                  ...result,
                  localLatestMigration: result.localLatestMigration ?? null,
                  historyIdMismatch: result.historyIdMismatch ?? false,
                },
              ]
            : [],
        ),
        commandContext,
      );
      const hasRemoteDrift = remoteVerificationResults.some((r) => r.hasDrift);

      if (hasRemoteDrift) {
        for (const result of remoteVerificationResults) {
          await assertRecordContinuable(
            client,
            workspaceId,
            result.namespace,
            assertDefined(
              verifiedStates.get(result.namespace),
              "the verification read every namespace",
            ),
            commandContext,
          );
        }
        logger.error("Remote schema drift detected:");
        logger.log(formatRemoteVerificationResults(remoteVerificationResults));
        logger.newline();
        const guidance = remoteDriftGuidance(commandContext, remoteVerificationResults);
        throw CLIError({
          code: "MIGRATION_REMOTE_DRIFT",
          message: "Remote schema verification failed",
          ...(guidance
            ? {
                details: [
                  "This may indicate:",
                  ...guidance.causes.map((cause) => `  - ${cause}`),
                ].join("\n"),
              }
            : {}),
          suggestion: [
            ...(guidance?.remedies ?? []),
            ...unsetCheckpointDriftHints(remoteVerificationResults, commandContext),
            "Use `schemaCheck: false` / `--no-schema-check` to skip this check (not recommended).",
          ].join("\n"),
          context: {
            namespaces: remoteVerificationResults
              .filter((result) => result.hasDrift)
              .map(({ namespace, remoteMigrationNumber, checkpointUnset, drifts }) => ({
                namespace,
                remoteMigrationNumber,
                ...(checkpointUnset ? { checkpointUnset } : {}),
                drifts: drifts.map((drift) => ({ ...drift })),
              })),
          },
        });
      }
      for (const result of remoteVerificationResults) {
        if (result.unfinishedRemovals) {
          unfinishedRemovals.set(result.namespace, {
            migrationNumber: result.remoteMigrationNumber,
            tableNames: result.unfinishedRemovals,
          });
        }
        if (result.interruptedMigration !== undefined) {
          interruptedMigrations[result.namespace] = result.interruptedMigration;
        }
      }
    }

    // Detect pending migrations (migration scripts that haven't been executed yet)
    const currentMigrationOverrides = new Map(
      checkpointRepairs.map((repair) => [repair.namespace, repair.to]),
    );
    const remoteStates = new Map<string, RemoteMigrationState>();
    pendingMigrations = await detectPendingMigrations(
      client,
      workspaceId,
      namespacesWithMigrations,
      config.path,
      currentMigrationOverrides,
      remoteStates,
      rebaselines,
    );
    if (noSchemaCheck) {
      const missing: CheckpointRecoveryInput[] = [];
      for (const [namespace, state] of remoteStates) {
        const location = locateRemoteCheckpoint(
          state,
          assertDefined(
            migrationsDirs.get(namespace),
            "every namespace with a remote state has a migrations directory",
          ),
          rebaselines.get(namespace),
        );
        if (location.kind === "outside") {
          missing.push({
            namespace,
            remoteMigrationNumber: location.number,
            localLatestMigration: location.localLatestMigration,
            historyIdMismatch: location.historyIdMismatch,
            ...(location.rebaselinePending
              ? { rebaselinePending: location.rebaselinePending }
              : {}),
          });
        } else if (location.kind === "inside" && location.checkpointRepair) {
          checkpointRepairs.push({ namespace, ...location.checkpointRepair });
          repairedStates.set(namespace, state);
          remoteStates.delete(namespace);
        }
      }
      assertCheckpointsInLocalHistory(missing, commandContext);
    }
    inProgress = await validateMigrationsInProgress(
      client,
      workspaceId,
      remoteStates,
      repairedStates,
      pendingMigrations,
      commandContext,
    );
    for (const repair of checkpointRepairs) {
      checkpoints.set(repair.namespace, { number: repair.to, historyId: repair.toHistoryId });
      const recorded = repairedStates.get(repair.namespace)?.maintenanceModeCheckpoint ?? null;
      if (recorded === null) continue;
      maintenanceModeCheckpoints[repair.namespace] =
        recorded === repair.from ? repair.to : recorded;
    }
    for (const [namespace, state] of remoteStates) {
      checkpoints.set(namespace, { number: state.number, historyId: state.historyId });
      if (state.maintenanceModeCheckpoint === null) continue;
      maintenanceModeCheckpoints[namespace] = state.maintenanceModeCheckpoint;
    }
  }

  return {
    ...(checkedScriptSources.size > 0 && { checkedScriptSources }),
    pendingMigrations,
    checkpointRepairs,
    namespacesWithMigrations,
    migrationFileState: captureMigrationFileState(namespacesWithMigrations),
    migrationHistoryIds,
    checkpoints,
    ...inProgress,
    maintenanceModeCheckpoints,
    unfinishedRemovals,
    interruptedMigrations,
    ...(noSchemaCheck && { schemaCheckSkipped: true as const }),
  };
}

/**
 * Tell what the deploy will do to the migration state it validated: warn about what it changes
 * besides running the migrations, and report the migrations it runs.
 * @param result - Validated migration state
 * @param inProgress - What the deploy does with the multi-step migrations in progress
 */
export function logMigrationPlanNotices(
  result: ValidateAndDetectResult,
  inProgress: readonly InProgressMigration[] = [],
): void {
  const { checkpointRepairs, unfinishedRemovals, interruptedMigrations, pendingMigrations } =
    result;
  for (const repair of checkpointRepairs) {
    logger.warn(
      `Remote migration checkpoint for ${repair.namespace} will be reset to 0000 after confirmation (${formatMigrationNumber(repair.from)} → 0000); ${
        result.schemaCheckSkipped
          ? "the remote schema was not compared with the local baseline"
          : "the remote schema already matches the local baseline"
      }.`,
    );
  }
  for (const [namespace, { migrationNumber, tableNames }] of unfinishedRemovals) {
    if (tableNames.length === 0) continue;
    reportWarning({
      type: "migrationTablesLeftToDelete",
      message: `An earlier deploy committed migration ${namespace}/${formatMigrationNumber(migrationNumber)} but did not delete the tables it removed: ${tableNames.join(", ")}. They will be deleted after confirmation.`,
      context: { namespace, migrationNumber, tables: [...tableNames] },
    });
  }
  for (const [namespace, migrationNumber] of Object.entries(interruptedMigrations)) {
    reportDeployProgress({ type: "migrationInterrupted", namespace, migrationNumber });
  }
  for (const migration of pendingMigrations) {
    const { scriptSkipped } = migration.diff;
    if (scriptSkipped) {
      reportDeployProgress({
        type: "migrationScriptSkipAcknowledged",
        namespace: migration.namespace,
        migrationNumber: migration.number,
        acknowledgedAt: scriptSkipped.acknowledgedAt,
        reason: scriptSkipped.reason,
      });
    }
    if (migration.scriptForm?.kind === "main" && migration.scriptForm.ignoredSteps) {
      reportWarning({
        type: "migrationStepsIgnored",
        message: ignoredStepsWarning(
          `${migration.namespace}/${formatMigrationNumber(migration.number)}`,
        ),
        context: { namespace: migration.namespace, migrationNumber: migration.number },
      });
    }
  }
  if (pendingMigrations.length > 0) {
    reportDeployProgress({
      type: "pendingMigrationsFound",
      migrations: pendingMigrations.map((migration) => ({
        namespace: migration.namespace,
        migrationNumber: migration.number,
        hasScript: migration.hasScript,
      })),
    });
  }
  for (const { namespace, migrationNumber, nextDeploy, message, suggestion } of inProgress) {
    const level = nextDeploy === "resume" || nextDeploy === "wait" ? "info" : "warn";
    reportDeployProgress({
      type: "migrationNotice",
      namespace,
      migrationNumber,
      level,
      message,
      ...(suggestion ? { suggestion } : {}),
    });
  }
}
