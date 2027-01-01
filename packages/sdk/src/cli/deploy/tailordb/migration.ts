/**
 * Migration execution service for TailorDB migrations
 *
 * Handles detection and execution of pending migration scripts. Every migration
 * runs as a temporary workflow job so its duration is not bound by the
 * synchronous function-execution deadline.
 */

import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import {
  AuthInvokerSchema,
  type AuthInvoker,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
  type WorkflowExecution,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import * as path from "pathe";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, isCLIError, locatedCLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { type OperatorClient } from "#/cli/platform/client";
import { authNamespacesDefining, parseMachineUserRef } from "#/cli/platform/machine-user";
import { protoEnumName } from "#/cli/platform/proto-enum";
import {
  bundleMigrationScript,
  bundleMigrationSteps,
  bundleSingleStepMigration,
  type BundleSingleStepMigrationOptions,
  type MigrationBundleResult,
} from "#/cli/tailordb/migrate/bundler";
import { type NamespaceWithMigrations } from "#/cli/tailordb/migrate/config";
import {
  formatMigrationScriptHint,
  formatNamespaceMigrationHint,
  migrationCommandContext,
  type MigrationCommandContext,
  type MigrationSubcommandArgs,
} from "#/cli/tailordb/migrate/hints";
import {
  COMPLETED_STEPS_ON_RESUME,
  describeMigrationCheckpoint,
  fetchRemoteMigrationState,
  formatMigrationResolveHint,
  isCheckpointStillOwned,
  matchesLocalMigrationHistory,
  type ExpectedMigrationCheckpoint,
  type MigrationResolution,
  type RemoteMigrationState,
} from "#/cli/tailordb/migrate/remote-state";
import { locateRemoteCheckpoint } from "#/cli/tailordb/migrate/schema-checks";
import {
  analyzeMigrationScript,
  countUnresolvedTodosInFile,
  UNRESOLVED_TODO_SUGGESTION,
  usesStepRunner,
} from "#/cli/tailordb/migrate/script-form";
import {
  loadDiff,
  getMigrationFiles,
  getMigrationFilePath,
  formatMigrationNumber,
  type RebaselineMarker,
} from "#/cli/tailordb/migrate/snapshot";
import {
  type MigrationInProgress,
  type MigrationRunKind,
  type PendingMigration,
  executionIdToLabel,
  inProgressLabel,
  MAINTENANCE_MODE_LABEL_KEY,
  MIGRATION_CLEANUP_LABEL_KEY,
  MIGRATION_EXECUTION_LABEL_KEY,
  MIGRATION_HISTORY_LABEL_KEY,
  MIGRATION_IN_PROGRESS_LABEL_KEY,
  MIGRATION_LABEL_KEY,
  MIGRATION_PRE_PHASE_LABEL_KEY,
  sanitizeMigrationLabel,
} from "#/cli/tailordb/migrate/types";
import { assertDefined } from "#/utils/assert";
import {
  type DeployOwner,
  resourceTrn,
  writeMetadataLabelsDirect,
  writeMetadataLabelsDroppingOnAppLabels,
} from "../label";
import { reportDeployProgress } from "../progress";
import { deploySignal, isDeployAbortReason } from "../signal";
import {
  assertMigrationSkipSteps,
  formatMigrationSkipSteps,
  type MigrationSkipStepsCheck,
  withAwaited,
} from "./migration-skip-steps";
import { ScriptRunTimer, type MaintenanceTimeline } from "./migration-timing";
import {
  executeMigrationAsWorkflow,
  executeMigrationStepsAsWorkflow,
  formatMigrationExecutionsHint,
  keepStepsFromRunningAgainAdvice,
  skipCompletedStepsAdvice,
  migrationStepRunnerName,
  migrationWorkflowResourceName,
  readUnsuccessfulStepsRun,
  removeMigrationWorkflowResources,
  type LongRunningMigrationResult,
  type MigrationRunEvent,
  type MigrationStepsWorkflowResult,
} from "./migration-workflow";
import type { Application, ServiceSettings } from "#/cli/services/application";
import type { MigrationScriptForm } from "#/cli/tailordb/migrate/script-form";
import type { AuthInvokerObject } from "#/types/auth.generated";
import type { TailorDBServiceConfig } from "#/types/tailordb.generated";
import type { ColumnTypeOptions } from "#/utils/field-column-type";

// ============================================================================
// Types
// ============================================================================

interface MigrationExecutionOptions {
  client: OperatorClient;
  workspaceId: string;
  invoker: AuthInvoker;
  env: Record<string, string | number | boolean>;
  configDir: string;
  /** Owner whose labels a migration's temporary resources carry. */
  owner: DeployOwner;
  maintenanceMode: boolean;
  skipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  awaitedRuns?: ReadonlySet<string> | undefined;
  /** Checkpoint each namespace must still have when one of its migrations starts running. */
  checkpoints: ReadonlyMap<string, ExpectedMigrationCheckpoint>;
  /** Migration history ID of the namespace's local migrations, if they have one. */
  localHistoryId: string | null;
  /** Config and workspace selection of the deploy, kept in the commands its errors suggest. */
  commandContext: MigrationCommandContext;
}

/**
 * Context for migration execution with per-namespace configuration
 */
export interface MigrationContext {
  client: OperatorClient;
  workspaceId: string;
  /** Machine user, with its Auth namespace, that runs the scripts of each namespace. */
  invokerByNamespace: ReadonlyMap<string, AuthInvokerObject>;
  env: Record<string, string | number | boolean>;
  /** Config file the deploy loaded. */
  configPath: string;
  /** Profile of the deploy, kept in the migration commands it suggests. */
  migrationRecoveryProfile?: string | undefined;
  /** Owner whose labels a migration's temporary resources carry. */
  owner: DeployOwner;
  /** Whether the migrating namespaces are in maintenance mode. */
  maintenanceMode: boolean;
  /** Steps of an in-progress multi-step migration to skip, keyed by namespace. */
  skipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Executions of in-progress multi-step migrations that this deploy waited for. */
  awaitedRuns?: ReadonlySet<string> | undefined;
  /** Migration history ID of each namespace's local migrations, or null when they have none. */
  migrationHistoryIds: Readonly<Record<string, string | null>>;
}

interface ExecutionResult {
  namespace: string;
  migrationNumber: number;
  success: boolean;
  logs?: string | undefined;
  error?: string | undefined;
  /** Thrown in place of a plain migration failure once the logs are shown. */
  failure?: Error | undefined;
  canceled?: boolean | undefined;
  /**
   * Whether the script's steps completed in an earlier run, which this deploy
   * reused without running them again.
   */
  reusedEarlierRun?: boolean | undefined;
}

// ============================================================================
// Migration Detection
// ============================================================================

/**
 * Read the migration after which a namespace's migrations are pending from TailorDB Service metadata
 * @param {OperatorClient} client - Operator client instance
 * @param {string} workspaceId - Workspace ID
 * @param {string} namespace - TailorDB namespace
 * @param migrationsDir - Migrations directory of the namespace
 * @param rebaseline - Rebaseline the local migration history starts from
 * @param remoteStates - Collects the namespace's full migration state when given
 * @returns Migration number (0 if none, or if a rebaseline replaced the namespace's checkpoint)
 */
async function fetchPendingAfter(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  migrationsDir: string,
  rebaseline: RebaselineMarker | undefined,
  remoteStates: Map<string, RemoteMigrationState> | undefined,
): Promise<number> {
  const state = await fetchRemoteMigrationState(
    client,
    resourceTrn(workspaceId, "tailordb", namespace),
  );
  remoteStates?.set(namespace, state);
  return locateRemoteCheckpoint(state, migrationsDir, rebaseline).pendingAfter;
}

/**
 * List the numbers of the migrations after a checkpoint, in the order a deploy applies them.
 * @param migrationsDir - Migrations directory path
 * @param checkpoint - Migration number the namespace is at
 * @returns Numbers of the migrations after the checkpoint
 */
function migrationNumbersAfter(migrationsDir: string, checkpoint: number): number[] {
  return getMigrationFiles(migrationsDir)
    .filter((file) => file.type === "diff" && file.number > checkpoint)
    .map((file) => file.number);
}

/**
 * Read a migration's diff and locate its script, without inspecting the script.
 * @param namespace - TailorDB namespace
 * @param migrationsDir - Migrations directory path
 * @param migrationNumber - Migration number
 * @returns The migration, without its script form
 */
function readPendingMigration(
  namespace: string,
  migrationsDir: string,
  migrationNumber: number,
): Omit<PendingMigration, "scriptForm"> {
  const diffPath = getMigrationFilePath(migrationsDir, migrationNumber, "diff");
  const scriptPath = getMigrationFilePath(migrationsDir, migrationNumber, "migrate");
  return {
    number: migrationNumber,
    scriptPath,
    hasScript: fs.existsSync(scriptPath),
    diffPath,
    namespace,
    migrationsDir,
    diff: loadDiff(diffPath),
  };
}

function withScriptForm(migration: Omit<PendingMigration, "scriptForm">): PendingMigration {
  return {
    ...migration,
    scriptForm: migration.hasScript ? analyzeMigrationScript(migration.scriptPath) : null,
  };
}

/**
 * Read the migrations a deploy applies after a checkpoint, without checking whether their scripts
 * are ready to run.
 * @param namespace - TailorDB namespace
 * @param migrationsDir - Migrations directory path
 * @param checkpoint - Migration number the namespace is at
 * @returns The migrations after the checkpoint, in the order a deploy applies them
 */
export function pendingMigrationsAfter(
  namespace: string,
  migrationsDir: string,
  checkpoint: number,
): PendingMigration[] {
  return migrationNumbersAfter(migrationsDir, checkpoint).map((migrationNumber) =>
    withScriptForm(readPendingMigration(namespace, migrationsDir, migrationNumber)),
  );
}

/**
 * Detect pending migrations that need to be executed
 * @param {OperatorClient} client - Operator client instance
 * @param {string} workspaceId - Workspace ID
 * @param {NamespaceWithMigrations[]} namespacesWithMigrations - Namespaces with migrations config
 * @param {string} [configPath] - Config file path, included in remediation guidance when provided
 * @param {ReadonlyMap<string, number>} [currentMigrationOverrides] - Confirmed current migration numbers to use instead of remote metadata
 * @param [remoteStates] - Collects the remote migration state of each namespace read from metadata
 * @param [rebaselines] - Rebaseline each namespace's local migration history starts from
 * @returns {Promise<PendingMigration[]>} List of pending migrations
 */
export async function detectPendingMigrations(
  client: OperatorClient,
  workspaceId: string,
  namespacesWithMigrations: NamespaceWithMigrations[],
  configPath?: string,
  currentMigrationOverrides?: ReadonlyMap<string, number>,
  remoteStates?: Map<string, RemoteMigrationState>,
  rebaselines?: ReadonlyMap<string, RebaselineMarker | undefined>,
): Promise<PendingMigration[]> {
  const pendingMigrations: PendingMigration[] = [];

  for (const { namespace, migrationsDir } of namespacesWithMigrations) {
    const pendingAfter =
      currentMigrationOverrides?.get(namespace) ??
      (await fetchPendingAfter(
        client,
        workspaceId,
        namespace,
        migrationsDir,
        rebaselines?.get(namespace),
        remoteStates,
      ));

    for (const migrationNumber of migrationNumbersAfter(migrationsDir, pendingAfter)) {
      const migration = readPendingMigration(namespace, migrationsDir, migrationNumber);
      const { diff, scriptPath, hasScript } = migration;

      // The migration script is executed when migrate.ts exists on disk.
      // Breaking changes hard-require a script unless the user recorded an
      // explicit skip acknowledgment; warnings (e.g. field_removed) may
      // optionally have one added via `tailordb migration script <num>`.
      if (diff.requiresMigrationScript && !hasScript && !diff.scriptSkipped) {
        const commandOptions = { migrationNumber, namespace, configPath };
        throw CLIError({
          code: "MIGRATION_SCRIPT_REQUIRED",
          message: `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} requires a migration script but migrate.ts was not found.`,
          suggestion: `Add a script: ${formatMigrationScriptHint(commandOptions)}\nOr record that no script is needed: ${formatMigrationScriptHint({ ...commandOptions, noScript: true })}`,
        });
      }
      if (diff.scriptSkipped && hasScript) {
        throw CLIError({
          code: "MIGRATION_SCRIPT_SKIP_CONFLICT",
          message: `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} has both a --no-script skip acknowledgment and migrate.ts.`,
          suggestion: `Keep the script and clear the stale acknowledgment: ${formatMigrationScriptHint({ migrationNumber, namespace, configPath })}\nOr keep the skip: delete migrate.ts`,
        });
      }

      if (hasScript && countUnresolvedTodosInFile(scriptPath) > 0) {
        throw CLIError({
          code: "MIGRATION_SCRIPT_REVIEW_REQUIRED",
          message: `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} still has a TODO() call or review marker in migrate.ts, where the generated script leaves a value or logic for you to decide.`,
          suggestion: UNRESOLVED_TODO_SUGGESTION,
        });
      }

      pendingMigrations.push(withScriptForm(migration));
    }
  }

  // Sort by namespace and migration number
  return pendingMigrations.toSorted((a, b) => {
    if (a.namespace !== b.namespace) {
      return a.namespace.localeCompare(b.namespace);
    }
    return a.number - b.number;
  });
}

// ============================================================================
// Migration Execution
// ============================================================================

/** Receives a migration run's progress for reporting and timing. */
interface MigrationRunReporter {
  onRunEvent: (event: MigrationRunEvent) => void;
  onStepsCompleted: (completedSteps: number, totalSteps: number) => void;
}

interface RunStatus {
  executionStatus: string;
  jobs: Array<{ name: string; status: string }>;
}

function runStatusOf(execution: WorkflowExecution): RunStatus {
  return {
    executionStatus: String(
      protoEnumName(WorkflowExecution_Status, execution.status) ?? execution.status,
    ),
    jobs: execution.jobExecutions.map((job) => ({
      name: job.kind.case === "jobFunction" ? job.kind.value.name : (job.kind.case ?? "job"),
      status: String(protoEnumName(WorkflowJobExecution_Status, job.status) ?? job.status),
    })),
  };
}

/**
 * Time a migration run's phases and report what it is doing.
 * @param migration - Migration whose script runs
 * @param timer - Timer of the run
 * @returns Callbacks for the run's progress
 */
function reportMigrationRun(
  migration: PendingMigration,
  timer: ScriptRunTimer,
): MigrationRunReporter {
  const ref = { namespace: migration.namespace, migrationNumber: migration.number };
  let steps: { completed: number; total: number } | undefined;
  let lastStatus: string | undefined;
  const reportUpdate = (at: number) => {
    reportDeployProgress({
      type: "migrationRunUpdated",
      ...ref,
      phase:
        timer.phase === "running" || timer.phase === "waitingOrRunning"
          ? timer.phase
          : "waitingToStart",
      phaseElapsedMs: at - timer.phaseStartedAt,
      ...(steps ? { steps } : {}),
    });
  };
  return {
    onRunEvent: (event) => {
      if (event.type === "finished") {
        timer.finished(event.at, event.scriptStarted);
        if (!timer.startObserved) {
          reportDeployProgress({ type: "migrationRunStartUnobserved", ...ref });
        }
        return;
      }
      const firstStart = event.type === "running" && !timer.startObserved;
      if (event.type === "waiting") timer.waiting(event.at);
      if (event.type === "running") timer.running(event.at);
      if (event.type === "unknown") timer.unknown(event.at);
      reportUpdate(event.at);
      if (event.type === "unknown") {
        reportDeployProgress({ type: "migrationRunStatusUnknown", ...ref });
      }
      if (firstStart) {
        reportDeployProgress({ type: "migrationScriptStarted", ...ref, waitedMs: timer.waitedMs });
      }
      if (event.type === "polled") {
        const status = runStatusOf(event.execution);
        const key = JSON.stringify(status);
        if (key !== lastStatus) {
          reportDeployProgress({ type: "migrationRunStatusChanged", ...ref, ...status });
        }
        lastStatus = key;
      }
    },
    onStepsCompleted: (completed, total) => {
      steps = { completed, total };
      reportUpdate(performance.now());
    },
  };
}

interface MigrationBundleOptions {
  env: Record<string, string | number | boolean>;
  configDir: string;
  /** Whether an earlier deploy left this migration in progress. */
  resumed: boolean;
  /** Steps the step runner reports as skipped. */
  skipSteps?: readonly string[] | undefined;
}

const SCRIPT_BUNDLE_FAILED = "MIGRATION_SCRIPT_BUNDLE_FAILED";

/**
 * Whether a failure is the bundler's, raised while bundling a pending migration's script.
 * @param error - Failure to inspect
 * @returns True when the bundler failed on the script
 */
export function isScriptBundleFailure(error: unknown): boolean {
  return error instanceof Error && getErrorDiagnostics(error).code === SCRIPT_BUNDLE_FAILED;
}

/**
 * Bundle a pending migration's script the way its run executes it.
 * @param migration - Pending migration with a script
 * @param options - Bundle options
 * @returns Bundled migration result
 */
async function bundlePendingMigration(
  migration: PendingMigration,
  options: MigrationBundleOptions,
): Promise<MigrationBundleResult> {
  const { env, configDir, resumed, skipSteps } = options;
  const form = migration.scriptForm;
  const columnTypes: ColumnTypeOptions = {
    temporal: migration.diff.temporal,
    decimal: migration.diff.decimal,
  };
  const dateDefault = migration.diff.dateRepresentation ?? "legacy";
  try {
    if (form?.kind !== "steps") {
      return await bundleMigrationScript(
        migration.scriptPath,
        migration.namespace,
        migration.number,
        env,
        configDir,
        columnTypes,
        dateDefault,
      );
    }
    const stepsOptions: Omit<BundleSingleStepMigrationOptions, "step"> = {
      sourceFile: migration.scriptPath,
      namespace: migration.namespace,
      migrationNumber: migration.number,
      env,
      baseDir: configDir,
      ...columnTypes,
      dateDefault,
    };
    return usesStepRunner(form, resumed)
      ? await bundleMigrationSteps({
          ...stepsOptions,
          order: form.order,
          skipSteps,
          runnerJobFunctionName: migrationStepRunnerName(
            migrationWorkflowResourceName(migration.namespace, migration.number),
          ),
        })
      : await bundleSingleStepMigration({
          ...stepsOptions,
          step: assertDefined(form.order[0], "a steps script has at least one step"),
        });
  } catch (error) {
    if (error instanceof Error && !isCLIError(error)) {
      withErrorDiagnostics(error, {
        code: SCRIPT_BUNDLE_FAILED,
        context: { namespace: migration.namespace, migrationNumber: migration.number },
      });
    }
    throw error;
  }
}

/**
 * Bundle the script of each pending migration so a script that cannot be
 * bundled fails the deploy before anything is applied.
 * @param pendingMigrations - Pending migrations
 * @param inProgressByNamespace - Migrations an earlier deploy left in progress, by namespace
 * @param env - Environment variables injected into the scripts
 * @param configDir - Directory of the config file
 */
async function assertMigrationScriptsBundle(
  pendingMigrations: readonly PendingMigration[],
  inProgressByNamespace: Readonly<Record<string, MigrationInProgress>>,
  env: Record<string, string | number | boolean>,
  configDir: string,
): Promise<void> {
  for (const migration of pendingMigrations) {
    if (!migration.hasScript) continue;
    await bundlePendingMigration(migration, {
      env,
      configDir,
      resumed: inProgressRecordOf(migration, inProgressByNamespace) !== undefined,
    });
  }
}

function inProgressRecordOf(
  migration: PendingMigration,
  inProgressByNamespace: Readonly<Record<string, MigrationInProgress>>,
): MigrationInProgress | undefined {
  const recorded = inProgressByNamespace[migration.namespace];
  return recorded?.number === migration.number ? recorded : undefined;
}

/**
 * Execute a single migration script
 * @param {MigrationExecutionOptions} options - Execution options
 * @param {PendingMigration} migration - Migration to execute
 * @param inProgress - What an earlier deploy recorded for this migration, if anything
 * @param reporter - Receives the run's progress
 * @returns {Promise<ExecutionResult>} Execution result
 */
async function executeSingleMigration(
  options: MigrationExecutionOptions,
  migration: PendingMigration,
  inProgress: MigrationInProgress | undefined,
  reporter: MigrationRunReporter,
): Promise<ExecutionResult> {
  const { client, workspaceId, invoker, env, configDir, owner } = options;
  const form = migration.scriptForm;
  if (form?.kind === "steps" && usesStepRunner(form, inProgress !== undefined)) {
    return executeStepsMigration(options, migration, form, inProgress, reporter);
  }

  const bundleResult = await bundlePendingMigration(migration, {
    env,
    configDir,
    resumed: inProgress !== undefined,
  });

  const notify = notifyOf(migration);
  const recording = { mayBeRecorded: false };
  let result: LongRunningMigrationResult;
  try {
    result = await executeMigrationAsWorkflow({
      client,
      workspaceId,
      code: bundleResult.bundledCode,
      namespace: migration.namespace,
      migrationNumber: migration.number,
      invoker,
      owner,
      maintenanceMode: options.maintenanceMode,
      commandContext: options.commandContext,
      onBeforeStart: async () => {
        await assertCheckpointUnchanged(options, migration);
        recording.mayBeRecorded = true;
        await writeMigrationInProgress(client, workspaceId, migration.namespace, {
          number: migration.number,
          kind: "main",
        });
      },
      onExecutionStarted: (executionId) =>
        writeMigrationInProgress(client, workspaceId, migration.namespace, {
          number: migration.number,
          executionId,
          kind: "main",
        }),
      onRunEvent: reporter.onRunEvent,
      signal: deploySignal(),
    });
  } catch (error) {
    const failure =
      recording.mayBeRecorded && !isMigrationOutcomeUnknown(error)
        ? await releaseMigrationInProgress(options, migration, error, notify, "main")
        : undefined;
    throw failure ?? error;
  }

  const executed = {
    namespace: migration.namespace,
    migrationNumber: migration.number,
    success: result.success,
    logs: result.logs,
    error: result.error,
  };
  if (result.success) return executed;
  const failure = recording.mayBeRecorded
    ? await releaseMigrationInProgress(
        options,
        migration,
        result.error ?? "Migration failed",
        notify,
        "main",
      )
    : undefined;
  if (failure) return { ...executed, failure };
  await removeRunResources(client, workspaceId, migration.namespace, migration.number);
  return executed;
}

/**
 * Report notices about a migration's run.
 * @param migration - Migration the notices are about
 * @returns Reports a notice, with what to do about it when there is something to do
 */
function notifyOf(migration: PendingMigration) {
  return (level: "info" | "warn", message: string, suggestion?: string) => {
    reportDeployProgress({
      type: "migrationNotice",
      namespace: migration.namespace,
      migrationNumber: migration.number,
      level,
      message,
      ...(suggestion ? { suggestion } : {}),
    });
  };
}

/**
 * Remove the temporary resources of a migration's run, warning instead of failing when they
 * cannot be removed.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 * @param migrationNumber - Migration whose run's resources are removed
 */
export async function removeRunResources(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  migrationNumber: number,
): Promise<void> {
  try {
    await removeMigrationWorkflowResources(client, workspaceId, namespace, migrationNumber);
  } catch (error) {
    reportWarning({
      type: "temporaryResourcesRemain",
      message:
        `Could not remove the temporary resources of migration ${namespace}/${formatMigrationNumber(migrationNumber)}: ` +
        (error instanceof Error ? error.message : String(error)),
      suggestion: "A later deploy removes them.",
      context: {
        subject: "migration",
        namespace,
        migrationNumber,
        error: errorToJson(error).error,
      },
    });
  }
}

/**
 * Update the migration label on TailorDB Service metadata
 * @param {OperatorClient} client - Operator client instance
 * @param {string} workspaceId - Workspace ID
 * @param {string} namespace - TailorDB namespace
 * @param {number} migrationNumber - Migration number to set
 * @param historyId - Optional migration history ID to set atomically with the checkpoint
 * @param recordMaintenanceMode - Whether to record, atomically with the checkpoint, that the namespace's tables are still in maintenance mode
 * @param recordCleanup - Whether to record, atomically with the checkpoint, that the tables the migration removed are still to be deleted
 * @param nextMigration - Migration the deploy starts next, recorded atomically with the checkpoint
 * @returns Whether the labels changed
 */
export async function updateMigrationLabel(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  migrationNumber: number,
  historyId?: string,
  recordMaintenanceMode = false,
  recordCleanup = false,
  nextMigration?: number,
): Promise<boolean> {
  const trn = resourceTrn(workspaceId, "tailordb", namespace);

  return writeMetadataLabelsDroppingOnAppLabels(client, {
    trn,
    labels: {
      [MIGRATION_LABEL_KEY]: sanitizeMigrationLabel(migrationNumber),
      ...(historyId ? { [MIGRATION_HISTORY_LABEL_KEY]: historyId } : {}),
      ...(recordMaintenanceMode
        ? { [MAINTENANCE_MODE_LABEL_KEY]: sanitizeMigrationLabel(migrationNumber) }
        : {}),
      ...(recordCleanup
        ? { [MIGRATION_CLEANUP_LABEL_KEY]: sanitizeMigrationLabel(migrationNumber) }
        : {}),
      ...(nextMigration === undefined
        ? {}
        : { [MIGRATION_PRE_PHASE_LABEL_KEY]: sanitizeMigrationLabel(nextMigration) }),
    },
    remove: [
      ...(nextMigration === undefined ? [MIGRATION_PRE_PHASE_LABEL_KEY] : []),
      ...(historyId ? [] : [MIGRATION_HISTORY_LABEL_KEY]),
      ...(recordCleanup ? [] : [MIGRATION_CLEANUP_LABEL_KEY]),
      MIGRATION_IN_PROGRESS_LABEL_KEY,
      MIGRATION_EXECUTION_LABEL_KEY,
    ],
  });
}

/**
 * Refuse to start a migration's run once its namespace no longer has the checkpoint this deploy
 * expects, since a record of the run would then not follow the checkpoint.
 * @param options - Execution options
 * @param migration - Migration about to start
 */
async function assertCheckpointUnchanged(
  options: MigrationExecutionOptions,
  migration: PendingMigration,
): Promise<void> {
  const expected = assertDefined(
    options.checkpoints.get(migration.namespace),
    "every namespace with a migration to run has an expected checkpoint",
  );
  const { namespace } = migration;
  let remoteState: RemoteMigrationState;
  try {
    remoteState = await fetchRemoteMigrationState(
      options.client,
      resourceTrn(options.workspaceId, "tailordb", namespace),
    );
  } catch (error) {
    throw CLIError({
      code: "MIGRATION_CHECKPOINT_UNVERIFIED",
      message:
        `Could not confirm migration checkpoint ${namespace}/${describeMigrationCheckpoint(expected.number)} before migration ${namespace}/${formatMigrationNumber(migration.number)} started: ` +
        (error instanceof Error ? error.message : String(error)),
      suggestion: "Deploy again.",
      cause: error,
    });
  }
  if (isCheckpointStillOwned(remoteState, expected)) return;
  const historyIdMismatch = !matchesLocalMigrationHistory(remoteState, options.localHistoryId);
  const history = remoteState.historyIdInvalid
    ? " with a migration history label that cannot be read"
    : historyIdMismatch
      ? " in a different migration history"
      : "";
  const command = (subcommand: MigrationSubcommandArgs) =>
    formatNamespaceMigrationHint({ ...options.commandContext, subcommand, namespace });
  const syncCommand = command([
    "sync",
    formatMigrationNumber(expected.number ?? 0),
    ...(historyIdMismatch ? ["--force"] : []),
  ]);
  throw CLIError({
    code: "MIGRATION_CHECKPOINT_CONFLICT",
    message: `Migration checkpoint ${namespace}/${describeMigrationCheckpoint(expected.number)} changed to ${describeMigrationCheckpoint(remoteState.number)}${history} before migration ${namespace}/${formatMigrationNumber(migration.number)} started.`,
    suggestion:
      "Another deploy or a 'tailor tailordb migration' command changed it while this deploy ran. " +
      `Run ${command(["status"])} to see it. ` +
      (historyIdMismatch
        ? "If another deploy is running, wait for it to finish. " +
          "To keep the migration history deployed to the workspace, deploy from a checkout of that history instead; " +
          `to replace it with the local migration history on purpose, run ${syncCommand}, then deploy again.`
        : "If another deploy is running, wait for it to finish; otherwise return the namespace to the checkpoint with " +
          `${syncCommand}. Then deploy again.`),
    context: {
      namespace,
      migrationNumber: migration.number,
      expectedCheckpoint: expected.number,
      remoteCheckpoint: remoteState.number,
      expectedHistoryId: expected.historyId,
      remoteHistoryId: remoteState.historyId,
      remoteHistoryIdInvalid: remoteState.historyIdInvalid,
      localHistoryId: options.localHistoryId,
      historyIdMismatch,
    },
  });
}

/**
 * Record that a migration's script is running, so a deploy that stops or fails
 * after a step committed leaves the next deploy able to resume it, and one that
 * loses track of a `main` run leaves the run to be settled.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 * @param record - The migration being applied, and the execution running it once started
 */
async function writeMigrationInProgress(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  record: MigrationInProgress,
): Promise<void> {
  const { executionId } = record;
  await writeMetadataLabelsDroppingOnAppLabels(client, {
    trn: resourceTrn(workspaceId, "tailordb", namespace),
    labels: {
      [MIGRATION_IN_PROGRESS_LABEL_KEY]: inProgressLabel(record.number, record.kind),
      ...(executionId ? { [MIGRATION_EXECUTION_LABEL_KEY]: executionIdToLabel(executionId) } : {}),
    },
    remove: executionId ? undefined : [MIGRATION_EXECUTION_LABEL_KEY],
  });
}

/**
 * Record that a deploy is about to start a migration's pre-migration schema changes, so a deploy
 * that stops before the migration is recorded as in progress leaves the next one able to tell
 * those changes from tables that were there before.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param migration - Migration about to start
 */
export async function recordMigrationPrePhase(
  client: OperatorClient,
  workspaceId: string,
  migration: PendingMigration,
): Promise<void> {
  await writeMetadataLabelsDroppingOnAppLabels(client, {
    trn: resourceTrn(workspaceId, "tailordb", migration.namespace),
    labels: { [MIGRATION_PRE_PHASE_LABEL_KEY]: sanitizeMigrationLabel(migration.number) },
  });
}

/**
 * Remove the record of a migration whose pre-migration schema changes were rolled back.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 */
export async function clearMigrationPrePhase(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
): Promise<void> {
  await writeMetadataLabelsDirect(client, {
    trn: resourceTrn(workspaceId, "tailordb", namespace),
    labels: {},
    remove: [MIGRATION_PRE_PHASE_LABEL_KEY],
  });
}

/**
 * Remove the in-progress record without moving the checkpoint.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 */
export async function clearMigrationInProgress(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
): Promise<void> {
  await writeMetadataLabelsDirect(client, {
    trn: resourceTrn(workspaceId, "tailordb", namespace),
    labels: {},
    remove: [MIGRATION_IN_PROGRESS_LABEL_KEY, MIGRATION_EXECUTION_LABEL_KEY],
  });
}

/**
 * Remove the record that the tables the checkpoint's migration removed are still to be deleted.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 */
export async function clearMigrationCleanupRecord(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
): Promise<void> {
  await writeMetadataLabelsDirect(client, {
    trn: resourceTrn(workspaceId, "tailordb", namespace),
    labels: {},
    remove: [MIGRATION_CLEANUP_LABEL_KEY],
  });
}

/**
 * Remove the record of a maintenance mode that has been lifted.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 */
export async function clearMaintenanceModeRecord(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
): Promise<void> {
  await writeMetadataLabelsDirect(client, {
    trn: resourceTrn(workspaceId, "tailordb", namespace),
    labels: {},
    remove: [MAINTENANCE_MODE_LABEL_KEY],
  });
}

/**
 * Whether a migration failure left steps committed, so its schema changes
 * must stay in place for the next deploy to resume.
 * @param error - Failure raised while executing migrations
 * @returns True for a partially applied migration
 */
export function isMigrationPartiallyApplied(error: unknown): boolean {
  return isCLIError(error) && error.code === "MIGRATION_PARTIALLY_APPLIED";
}

/**
 * Whether a migration run's outcome is unknown, so its schema changes must
 * stay in place until the user settles the migration.
 * @param error - Failure raised while executing migrations
 * @returns True for a run whose outcome is unknown
 */
export function isMigrationOutcomeUnknown(error: unknown): boolean {
  return isCLIError(error) && error.code === "MIGRATION_OUTCOME_UNKNOWN";
}

/**
 * Whether a migration's run was refused before it started because its namespace's checkpoint
 * changed or could not be confirmed, so the failure is not the script's.
 * @param error - Failure raised while executing migrations
 * @returns True for a run refused before it started
 */
export function isMigrationStartRefused(error: unknown): error is CLIError {
  return (
    isCLIError(error) &&
    (error.code === "MIGRATION_CHECKPOINT_CONFLICT" ||
      error.code === "MIGRATION_CHECKPOINT_UNVERIFIED")
  );
}

/**
 * Whether a partially applied migration's run was observed in a final state, so
 * rolling back its schema cannot race a step that is still writing.
 * @param error - Failure raised while executing migrations
 * @returns True when the run ended
 */
export function isMigrationRunEnded(error: unknown): boolean {
  return (
    isCLIError(error) &&
    error.code === "MIGRATION_PARTIALLY_APPLIED" &&
    error.context?.runEnded === true
  );
}

function withMaintenanceModeNote(
  suggestion: string | undefined,
  namespace: string,
  maintenanceMode: boolean,
  until = "Until the migration completes",
): string | undefined {
  if (!maintenanceMode) return suggestion;
  const note = `${until}, the tables of namespace '${namespace}' stay in maintenance mode, as during the migration.`;
  return suggestion ? `${suggestion} ${note}` : note;
}

function canceledRunAdvice(namespace: string, completedSteps: readonly string[]): string {
  const skipSteps = formatMigrationSkipSteps(new Map([[namespace, completedSteps]]));
  return skipSteps
    ? `The run was canceled, so the next deploy runs every step again. ${skipCompletedStepsAdvice(completedSteps, skipSteps)}`
    : "The run was canceled, so the next deploy runs every step again; each step must be safe to run twice.";
}

/** What a steps run left, as the error reporting a partially applied migration describes it. */
interface PartialApplication extends Pick<
  MigrationStepsWorkflowResult,
  "completedSteps" | "failedSteps" | "executionId" | "runEnded" | "canceled"
> {
  /** Whether this deploy removed the earlier run and stopped before a new one started. */
  earlierRunRemoved?: boolean | undefined;
}

function partiallyAppliedError(
  migration: PendingMigration,
  result: PartialApplication,
  cause: unknown,
  options: Pick<MigrationExecutionOptions, "maintenanceMode" | "commandContext">,
): Error {
  const migrationLabel = `${migration.namespace}/${formatMigrationNumber(migration.number)}`;
  const failed = result.failedSteps.length > 0 ? ` at ${result.failedSteps.join(", ")}` : "";
  const completed =
    result.completedSteps.length > 0
      ? ` after ${result.completedSteps.join(", ")} completed`
      : " after some steps may have completed";
  const ownSuggestion = isCLIError(cause) ? cause.suggestion : undefined;
  return CLIError({
    code: "MIGRATION_PARTIALLY_APPLIED",
    message: `Migration ${migrationLabel} failed${failed}${completed}: ${
      cause instanceof Error ? cause.message : String(cause)
    }`,
    suggestion: withMaintenanceModeNote(
      result.earlierRunRemoved
        ? [
            ownSuggestion,
            "This deploy stopped after it removed what was left of the migration's earlier run and before it started a new one, so the next deploy runs every step again, including any that already succeeded, and cannot skip any.",
            keepStepsFromRunningAgainAdvice(migration.namespace, options.commandContext),
          ]
            .filter(Boolean)
            .join(" ")
        : ownSuggestion ||
            (isDeployAbortReason(cause)
              ? `This deploy stopped before running the steps. Deploy again to run them; ${COMPLETED_STEPS_ON_RESUME}.`
              : result.canceled
                ? canceledRunAdvice(migration.namespace, result.completedSteps)
                : result.runEnded === false
                  ? `Run ${formatMigrationExecutionsHint(migration.namespace, migration.number, options.commandContext)} until its execution has finished, then deploy again; ${COMPLETED_STEPS_ON_RESUME}.`
                  : `Fix the failing step in migrate.ts and deploy again; ${COMPLETED_STEPS_ON_RESUME}.`),
      migration.namespace,
      options.maintenanceMode,
    ),
    context: {
      namespace: migration.namespace,
      migrationNumber: migration.number,
      completedSteps: result.completedSteps,
      failedSteps: result.failedSteps,
      ...(result.executionId ? { executionId: result.executionId } : {}),
      ...(result.runEnded ? { runEnded: true } : {}),
      ...(result.canceled ? { canceled: true } : {}),
    },
    cause,
  });
}

/**
 * Recovery advice attached to the failure that a rollback error replaces. A CLI error's advice
 * is left out: the rollback error says how to go on from the state it leaves.
 * @param cause - The failure that triggered the rollback
 * @returns The advice to keep, if any
 */
function causeSuggestion(cause: unknown): string | undefined {
  return cause instanceof Error && !isCLIError(cause)
    ? getErrorDiagnostics(cause).suggestion
    : undefined;
}

/**
 * The failure of a migration that asked to be rolled back and was.
 * @param migration - Migration whose schema changes were rolled back
 * @param cause - The failure that triggered the rollback
 * @param testAgain - What to do after a failure in a migration test, in place of deploying again
 * @returns The error to raise in place of the original failure
 */
export function rolledBackError(
  migration: PendingMigration,
  cause: unknown,
  testAgain?: string,
): Error {
  const { namespace } = migration;
  const checkpoint = formatMigrationNumber(migration.number - 1);
  const causeHint = causeSuggestion(cause);
  const canceled = isCLIError(cause) && cause.context?.canceled === true;
  return CLIError({
    code: "MIGRATION_ROLLED_BACK",
    message: cause instanceof Error ? cause.message : String(cause),
    suggestion:
      `Migration ${namespace}/${formatMigrationNumber(migration.number)} was rolled back to migration ${checkpoint} and is no longer in progress; ` +
      "any table the rollback could not revert is listed in a warning above. " +
      (testAgain ??
        (canceled
          ? "The run was canceled; deploy again to run every step from the beginning."
          : "Fix the failure in migrate.ts and deploy again: the next deploy runs every step again from the beginning.")) +
      (causeHint ? ` ${causeHint}` : ""),
    context: { namespace, migrationNumber: migration.number, ...(canceled ? { canceled } : {}) },
    cause,
  });
}

/** An in-progress record a failed migration could not clear. */
export interface RemainingRecord {
  /** Whether the remote state confirmed the migration's own record remains. */
  confirmed: boolean;
  /** How the record's run executes the script; a deploy does not resume a `main` run. */
  kind: MigrationRunKind;
}

/**
 * The failure of a migration that is rolled back on failure but whose in-progress
 * record could not be cleared, so its schema was left as it is.
 * @param migration - Migration that stays in progress
 * @param cause - The failure that triggered the rollback
 * @param maintenanceMode - Whether the namespace's tables stay in maintenance mode
 * @param record - The record that remains; a `main` one is of a run that succeeded
 * @param commandContext - Config and workspace selection of the deploy, kept in the suggested commands
 * @returns The error to raise in place of the original failure
 */
export function rollbackSkippedError(
  migration: PendingMigration,
  cause: unknown,
  maintenanceMode: boolean,
  record: RemainingRecord,
  commandContext: MigrationCommandContext,
): Error {
  const { namespace } = migration;
  const resolveHint = (resolution: MigrationResolution) =>
    formatMigrationResolveHint(resolution, namespace, commandContext);
  const next =
    record.kind === "main"
      ? "Its in-progress record could not be cleared, so its schema was not rolled back, and deploys stop before changing anything until the migration is settled. " +
        `Once the data meets the migration's schema, run ${resolveHint("complete")} to keep what its script wrote; ` +
        `or run ${resolveHint("rollback")} to return to migration ${formatMigrationNumber(migration.number - 1)}.`
      : "Its in-progress record could not be cleared, so its schema was not rolled back and the migration stays in progress. " +
        `Deploy again to resume it, or run ${resolveHint("rollback")} to roll it back without deploying.`;
  return CLIError({
    code: "MIGRATION_PARTIALLY_APPLIED",
    message: cause instanceof Error ? cause.message : String(cause),
    suggestion: [
      withMaintenanceModeNote(next, namespace, maintenanceMode, "Until then"),
      causeSuggestion(cause),
    ]
      .filter(Boolean)
      .join(" "),
    context: {
      namespace,
      migrationNumber: migration.number,
      rollbackSkipped: true,
      ...(record.confirmed ? { recordConfirmed: true } : {}),
    },
    cause,
  });
}

/**
 * Whether a rollback was skipped because the migration's own in-progress record was confirmed to
 * remain, so the migration resumes from the schema its Pre-phase left.
 * @param error - Failure raised while rolling back
 * @returns True when the rollback was skipped with the record confirmed
 */
export function isRollbackSkippedWithRecord(error: unknown): boolean {
  return (
    isCLIError(error) &&
    error.code === "MIGRATION_PARTIALLY_APPLIED" &&
    error.context?.rollbackSkipped === true &&
    error.context.recordConfirmed === true
  );
}

function unreleasedRecordError(
  migration: PendingMigration,
  cause: unknown,
  record: RemainingRecord,
  maintenanceMode: boolean,
  commandContext: MigrationCommandContext,
): Error {
  const { namespace } = migration;
  const number = formatMigrationNumber(migration.number);
  const checkpoint = formatMigrationNumber(migration.number - 1);
  const command = (subcommand: MigrationSubcommandArgs) =>
    formatNamespaceMigrationHint({ ...commandContext, subcommand, namespace });
  const resolveRollback = formatMigrationResolveHint("rollback", namespace, commandContext);
  const deployAgain = isDeployAbortReason(cause)
    ? "deploy again"
    : "fix the failure and deploy again";
  const next = !record.confirmed
    ? `Whether it is still recorded as in progress could not be confirmed, so its pre-migration schema stays in place. ` +
      `Run ${command(["status"])}: if it reports migration ${number} in progress, ` +
      (record.kind === "main"
        ? `run ${resolveRollback} to clear the record, then ${deployAgain}; `
        : `${deployAgain}, or run ${resolveRollback} to clear the record without deploying; `) +
      `otherwise run ${command(["sync", checkpoint])} to return the schema to migration ${checkpoint}, then deploy again.`
    : record.kind === "main"
      ? "Its in-progress record could not be cleared, so its pre-migration schema stays in place, and deploys stop before changing anything until the record is cleared. " +
        `Run ${resolveRollback} to clear it, then ${deployAgain}.`
      : "Its in-progress record could not be cleared, so its pre-migration schema stays in place and the next deploy runs every step again. " +
        `${deployAgain.charAt(0).toUpperCase()}${deployAgain.slice(1)}, or run ${resolveRollback} to clear the record without deploying.`;
  const reason = cause instanceof Error ? cause.message : String(cause);
  return CLIError({
    code: "MIGRATION_PARTIALLY_APPLIED",
    message:
      record.kind === "main"
        ? `Migration ${namespace}/${number} failed: ${reason}`
        : `Migration ${namespace}/${number} failed before any step completed: ${reason}`,
    suggestion: withMaintenanceModeNote(next, namespace, maintenanceMode, "Until then"),
    context: {
      namespace,
      migrationNumber: migration.number,
      ...(record.kind === "main" ? {} : { completedSteps: [], failedSteps: [] }),
    },
    cause,
  });
}

function unconfirmedStartError(
  migration: PendingMigration,
  cause: CLIError,
  maintenanceMode: boolean,
): Error {
  return CLIError({
    code: "MIGRATION_PARTIALLY_APPLIED",
    message: cause.message,
    suggestion: withMaintenanceModeNote(cause.suggestion, migration.namespace, maintenanceMode),
    context: {
      namespace: migration.namespace,
      migrationNumber: migration.number,
      completedSteps: [],
      failedSteps: [],
    },
    cause,
  });
}

/**
 * Clear the in-progress record of a migration whose script wrote nothing that
 * stays: no step committed, or a `main` run failed. When the record may remain,
 * the migration stays in progress so the Pre-phase schema matches what the
 * record describes.
 * @param options - Execution options
 * @param migration - Migration whose run failed
 * @param cause - The run's failure
 * @param notify - Reports the record that could not be cleared
 * @param kind - How the run executes the script
 * @returns The error to raise instead when the record may remain
 */
async function releaseMigrationInProgress(
  options: MigrationExecutionOptions,
  migration: PendingMigration,
  cause: unknown,
  notify: (level: "warn", message: string) => void,
  kind: MigrationRunKind,
): Promise<Error | undefined> {
  try {
    await clearMigrationInProgress(options.client, options.workspaceId, migration.namespace);
    return undefined;
  } catch (error) {
    let state: RemoteMigrationState;
    try {
      state = await fetchRemoteMigrationState(
        options.client,
        resourceTrn(options.workspaceId, "tailordb", migration.namespace),
      );
    } catch {
      return unreleasedRecordError(
        migration,
        cause,
        { confirmed: false, kind },
        options.maintenanceMode,
        options.commandContext,
      );
    }
    if (!state.inProgressInvalid && state.inProgress?.number !== migration.number) {
      return undefined;
    }
    notify(
      "warn",
      `Could not clear the in-progress record of migration ${migration.namespace}/${formatMigrationNumber(migration.number)}: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return unreleasedRecordError(
      migration,
      cause,
      { confirmed: true, kind },
      options.maintenanceMode,
      options.commandContext,
    );
  }
}

/**
 * Execute a multi-step migration, recording it as in progress until its
 * checkpoint is committed.
 * @param options - Execution options
 * @param migration - Migration to execute
 * @param form - The script's validated steps
 * @param inProgress - What an earlier deploy recorded for this migration, if anything
 * @param reporter - Receives the run's progress
 * @returns Execution result
 */
async function executeStepsMigration(
  options: MigrationExecutionOptions,
  migration: PendingMigration,
  form: Extract<MigrationScriptForm, { kind: "steps" }>,
  inProgress: MigrationInProgress | undefined,
  reporter: MigrationRunReporter,
): Promise<ExecutionResult> {
  const { client, workspaceId, invoker, env, configDir, owner } = options;
  const skipSteps = (inProgress && options.skipSteps?.get(migration.namespace)) || [];
  const bundleResult = await bundlePendingMigration(migration, {
    env,
    configDir,
    resumed: inProgress !== undefined,
    skipSteps,
  });

  const notify = notifyOf(migration);
  let mayBeRecorded = inProgress !== undefined;
  let started = inProgress !== undefined;
  let earlierRunRemoved = false;
  let result: MigrationStepsWorkflowResult;
  try {
    result = await executeMigrationStepsAsWorkflow({
      client,
      workspaceId,
      code: bundleResult.bundledCode,
      namespace: migration.namespace,
      migrationNumber: migration.number,
      invoker,
      owner,
      maintenanceMode: options.maintenanceMode,
      order: form.order,
      skipSteps,
      inProgress: inProgress && withAwaited(inProgress, options.awaitedRuns),
      notify,
      onBeforeStart: async () => {
        await assertCheckpointUnchanged(options, migration);
        mayBeRecorded = true;
        await writeMigrationInProgress(client, workspaceId, migration.namespace, {
          number: migration.number,
          kind: "steps",
        });
      },
      onRemovingLeftovers: () => {
        earlierRunRemoved = true;
      },
      onExecutionStarted: async (executionId) => {
        started = true;
        earlierRunRemoved = false;
        await writeMigrationInProgress(client, workspaceId, migration.namespace, {
          number: migration.number,
          executionId,
          kind: "steps",
        });
      },
      onStepsCompleted: reporter.onStepsCompleted,
      onRunEvent: reporter.onRunEvent,
      signal: deploySignal(),
    });
  } catch (error) {
    if (isCLIError(error) && error.code === "MIGRATION_START_UNCONFIRMED") {
      throw unconfirmedStartError(migration, error, options.maintenanceMode);
    }
    if (isMigrationStartRefused(error)) throw error;
    const anotherRunActive = isCLIError(error) && error.code === "MIGRATION_EXECUTION_ACTIVE";
    if (started || anotherRunActive) {
      throw partiallyAppliedError(
        migration,
        { completedSteps: [], failedSteps: [], earlierRunRemoved },
        error,
        options,
      );
    }
    const failure = mayBeRecorded
      ? await releaseMigrationInProgress(options, migration, error, notify, "steps")
      : undefined;
    throw failure ?? error;
  }

  if (result.success) {
    return {
      namespace: migration.namespace,
      migrationNumber: migration.number,
      success: true,
      logs: result.logs,
      ...(result.reusedEarlierRun ? { reusedEarlierRun: true } : {}),
    };
  }
  const failed = {
    namespace: migration.namespace,
    migrationNumber: migration.number,
    success: false,
    logs: result.logs,
    error: result.error,
    ...(result.canceled ? { canceled: true } : {}),
  };
  if (result.stepsMayHaveCommitted || inProgress) {
    return {
      ...failed,
      failure: partiallyAppliedError(
        migration,
        result,
        result.error ?? "Migration failed",
        options,
      ),
    };
  }
  const failure = await releaseMigrationInProgress(
    options,
    migration,
    result.error ?? "Migration failed",
    notify,
    "steps",
  );
  return failure ? { ...failed, failure } : failed;
}

/**
 * Execute all pending migrations, grouping by namespace and using appropriate machine user
 * @param {MigrationContext} context - Migration context with per-namespace configuration
 * @param {PendingMigration[]} migrations - Migrations to execute
 * @param checkpoints - Checkpoint each namespace must still have when its migration starts running
 * @param inProgressByNamespace - Migrations an earlier deploy left in progress, by namespace
 * @param timeline - Receives the phases of each migration run
 * @returns {Promise<void>}
 */
export async function executeMigrations(
  context: MigrationContext,
  migrations: PendingMigration[],
  checkpoints: ReadonlyMap<string, ExpectedMigrationCheckpoint>,
  inProgressByNamespace: Readonly<Record<string, MigrationInProgress>> = {},
  timeline?: MaintenanceTimeline,
): Promise<void> {
  // Run migrate.ts whenever the file exists on disk. Required for breaking changes,
  // optional for warning-tier changes (e.g. field_removed).
  const migrationsWithScripts = migrations.filter((m) => m.hasScript);

  if (migrationsWithScripts.length === 0) {
    return;
  }

  // Group migrations by namespace
  const migrationsByNamespace = groupMigrationsByNamespace(migrationsWithScripts);

  // Execute migrations for each namespace with appropriate machine user
  for (const [namespace, namespaceMigrations] of migrationsByNamespace) {
    const invoker = create(
      AuthInvokerSchema,
      assertDefined(
        context.invokerByNamespace.get(namespace),
        `machine user for namespace '${namespace}' was not resolved`,
      ),
    );

    const options: MigrationExecutionOptions = {
      client: context.client,
      workspaceId: context.workspaceId,
      invoker,
      env: context.env,
      configDir: path.dirname(context.configPath),
      owner: context.owner,
      maintenanceMode: context.maintenanceMode,
      skipSteps: context.skipSteps,
      awaitedRuns: context.awaitedRuns,
      checkpoints,
      localHistoryId: context.migrationHistoryIds[namespace] ?? null,
      commandContext: migrationCommandContext({
        workspaceId: context.workspaceId,
        profile: context.migrationRecoveryProfile,
        configPath: context.configPath,
      }),
    };

    reportDeployProgress({
      type: "migrationMachineUserSelected",
      namespace,
      authNamespace: invoker.namespace,
      machineUser: invoker.machineUserName,
    });

    for (const migration of namespaceMigrations) {
      const migrationLabel = `${migration.namespace}/${formatMigrationNumber(migration.number)}`;
      const ref = { namespace: migration.namespace, migrationNumber: migration.number };
      const timer = new ScriptRunTimer(migration.namespace, migration.number);
      reportDeployProgress({ type: "migrationStarted", ...ref });

      let result: ExecutionResult;
      try {
        result = await executeSingleMigration(
          options,
          migration,
          inProgressRecordOf(migration, inProgressByNamespace),
          reportMigrationRun(migration, timer),
        );
      } catch (error) {
        reportDeployProgress({ type: "migrationRunEnded", ...ref });
        reportDeployProgress(
          isMigrationOutcomeUnknown(error)
            ? { type: "migrationOutcomeUnknown", ...ref }
            : { type: "migrationFailed", ...ref, startRefused: isMigrationStartRefused(error) },
        );
        timeline?.recordScript(timer);
        throw error;
      }
      reportDeployProgress({ type: "migrationRunEnded", ...ref });
      timeline?.recordScript(timer);

      if (result.success) {
        reportDeployProgress({
          type: "migrationSucceeded",
          ...ref,
          reusedEarlierRun: result.reusedEarlierRun === true,
          startObserved: timer.startObserved,
          waitedMs: timer.waitedMs,
          ranMs: timer.ranMs,
          unobservedMs: timer.unobservedMs,
          logs: result.logs ?? "",
        });
      } else {
        reportDeployProgress({
          type: "migrationFailed",
          ...ref,
          startRefused: false,
          ...(result.logs ? { logs: result.logs } : {}),
        });
        throw (
          result.failure ??
          CLIError({
            code: "MIGRATION_FAILED",
            message: `Migration ${migrationLabel} failed${result.error ? `: ${result.error}` : ""}`,
            context: {
              namespace: migration.namespace,
              migrationNumber: migration.number,
              ...(result.canceled ? { canceled: true } : {}),
            },
          })
        );
      }
    }
  }
}

/** The auth, config, and environment variables a deploy runs its migration scripts with. */
interface MigrationRunSource {
  application: Pick<Application, "authServices" | "env">;
  config: ServiceSettings;
  /** Machine user that runs every namespace's scripts in place of the configured one. */
  migrationMachineUserOverride?: string | undefined;
}

/** Machine user, with its Auth namespace, that runs the migration scripts of each namespace. */
export interface MigrationMachineUsers {
  byNamespace: ReadonlyMap<string, AuthInvokerObject>;
}

/**
 * Resolve the machine user that runs the scripts of the pending migrations,
 * failing when one cannot run them.
 * @param source - Auth, config, and override to resolve from
 * @param pendingMigrations - Pending migrations
 * @returns Machine user of each namespace with a script to run, or undefined when no script runs
 */
export function resolveMigrationMachineUsers(
  source: MigrationRunSource,
  pendingMigrations: readonly PendingMigration[],
): MigrationMachineUsers | undefined {
  return resolveScriptMachineUsers(
    source,
    pendingMigrations.filter((migration) => migration.hasScript).map(({ namespace }) => namespace),
  );
}

type NamespaceMachineUser = { namespace: string; machineUser: string };

/**
 * Resolve machine users for namespaces that execute scripts. A configured machine user runs as
 * the Auth service that defines it; without one, the only Auth service's first machine user does.
 * @param source - Auth, config, and override to resolve from
 * @param scriptNamespaces - Namespaces with scripts to run
 * @returns Machine users, or undefined when no script runs
 */
export function resolveScriptMachineUsers(
  source: MigrationRunSource,
  scriptNamespaces: readonly string[],
): MigrationMachineUsers | undefined {
  const namespaces = new Set(scriptNamespaces);
  if (namespaces.size === 0) return undefined;
  const authServices = source.application.authServices;
  const [onlyAuth, ...otherAuths] = authServices;
  const configPath = source.config.path;
  if (onlyAuth === undefined) {
    throw locatedCLIError(
      { file: configPath },
      {
        code: "AUTH_CONFIG_REQUIRED",
        message: "Auth configuration is required to execute migration scripts.",
        suggestion:
          "Define auth with machine users in this config; migration scripts run as one of them.",
        context: { namespaces: [...namespaces] },
      },
    );
  }
  const machineUsersOf = (auth: (typeof authServices)[number]) =>
    Object.keys(auth.config.machineUsers ?? {});
  const byNamespace = new Map<string, AuthInvokerObject>();
  const missing: string[] = [];
  const undefinedMachineUsers: NamespaceMachineUser[] = [];
  const ambiguous: Array<NamespaceMachineUser & { authNamespaces: string[] }> = [];
  for (const namespace of namespaces) {
    const migrationConfig = (source.config.db?.[namespace] as TailorDBServiceConfig | undefined)
      ?.migration;
    const configured =
      source.migrationMachineUserOverride ?? (migrationConfig?.machineUser || undefined);
    if (configured === undefined) {
      const machineUser = otherAuths.length === 0 ? machineUsersOf(onlyAuth)[0] : undefined;
      if (machineUser === undefined) missing.push(namespace);
      else
        byNamespace.set(namespace, {
          namespace: onlyAuth.config.name,
          machineUserName: machineUser,
        });
      continue;
    }
    const { authNamespace: named, name } =
      source.migrationMachineUserOverride === undefined
        ? { authNamespace: undefined, name: configured }
        : parseMachineUserRef(configured);
    const defining = authNamespacesDefining(
      name,
      authServices
        .filter((auth) => named === undefined || auth.config.name === named)
        .map((auth) => ({ name: auth.config.name, machineUsers: machineUsersOf(auth) })),
    );
    const [authNamespace, ...alsoDefining] = defining;
    if (authNamespace === undefined)
      undefinedMachineUsers.push({ namespace, machineUser: configured });
    else if (alsoDefining.length > 0) {
      ambiguous.push({ namespace, machineUser: configured, authNamespaces: defining });
    } else byNamespace.set(namespace, { namespace: authNamespace, machineUserName: name });
  }
  if (missing.length > 0) {
    throw locatedCLIError(
      { file: configPath },
      {
        code: "MACHINE_USER_REQUIRED",
        message: `No machine user available for migration execution in ${describeNamespaces(missing)}.`,
        suggestion:
          otherAuths.length === 0
            ? "Either configure 'migration.machineUser' in db config or define machine users in auth config."
            : "Configure 'migration.machineUser' in db config: the config defines several Auth services.",
        context: { namespaces: missing },
      },
    );
  }
  if (undefinedMachineUsers.length > 0) {
    const authNamespaces = authServices.map(({ config }) => config.name);
    const described = undefinedMachineUsers
      .map(({ namespace, machineUser }) => `'${machineUser}' (namespace '${namespace}')`)
      .join(", ");
    throw locatedCLIError(
      { file: configPath },
      {
        code: "MACHINE_USER_NOT_FOUND",
        message:
          otherAuths.length === 0
            ? `Machine user for migration execution is not defined in auth '${onlyAuth.config.name}': ${described}.`
            : `Machine user for migration execution is not defined in any of the Auth services ${authNamespaces.join(", ")}: ${described}.`,
        suggestion: undefinedMachineUserSuggestion(
          [...new Set(authServices.flatMap(machineUsersOf))],
          source.migrationMachineUserOverride,
        ),
        context:
          otherAuths.length === 0
            ? { authNamespace: onlyAuth.config.name, machineUsers: undefinedMachineUsers }
            : { authNamespaces, machineUsers: undefinedMachineUsers },
      },
    );
  }
  if (ambiguous.length > 0) {
    throw locatedCLIError(
      { file: configPath },
      {
        code: "MACHINE_USER_AMBIGUOUS",
        message: `Machine user for migration execution is defined in several Auth services: ${ambiguous
          .map(
            ({ namespace, machineUser, authNamespaces }) =>
              `'${machineUser}' (namespace '${namespace}') in ${authNamespaces.join(", ")}`,
          )
          .join("; ")}.`,
        suggestion: "Rename the machine user so that one Auth service defines it.",
        context: { machineUsers: ambiguous },
      },
    );
  }
  return { byNamespace };
}

function undefinedMachineUserSuggestion(
  authMachineUsers: readonly string[],
  override: string | undefined,
): string {
  if (override !== undefined) {
    return authMachineUsers.length > 0
      ? `Pass a machine user defined in auth.machineUsers to --machine-user (${authMachineUsers.join(", ")}), or add '${override}' to auth.machineUsers.`
      : `Add '${override}' to auth.machineUsers.`;
  }
  return authMachineUsers.length > 0
    ? `Add the machine user to auth.machineUsers, or use one that is defined: ${authMachineUsers.join(", ")}.`
    : "Add the machine user to auth.machineUsers.";
}

function describeNamespaces(namespaces: readonly string[]): string {
  const quoted = namespaces.map((namespace) => `'${namespace}'`).join(", ");
  return `${namespaces.length === 1 ? "namespace" : "namespaces"} ${quoted}`;
}

/** The pending migrations a deploy checks while planning, and what it checks them against. */
export interface PendingMigrationsRunnableCheck extends MigrationSkipStepsCheck {
  pendingMigrations: readonly PendingMigration[];
  /** Auth, config, and environment variables of the deploy */
  source: MigrationRunSource;
}

/**
 * Stop a deploy that waited for the run of a multi-step migration in progress when the run did not
 * complete the migration. One whose script asks for a rollback goes on, and rolls it back.
 * @param check - The pending migrations, the runs the deploy waited for, and the deploy's config
 */
export async function assertAwaitedRunsSucceeded(
  check: PendingMigrationsRunnableCheck,
): Promise<void> {
  const { client, workspaceId, commandContext, inProgressByNamespace, source } = check;
  for (const migration of check.pendingMigrations) {
    const { namespace, number: migrationNumber, scriptForm } = migration;
    if (scriptForm?.kind !== "steps" || scriptForm.rollbackOnFailure) continue;
    const recorded = inProgressRecordOf(migration, inProgressByNamespace);
    const inProgress = recorded && withAwaited(recorded, check.awaitedRuns);
    if (!inProgress?.awaited) continue;
    const run = await readUnsuccessfulStepsRun({
      client,
      workspaceId,
      namespace,
      migrationNumber,
      order: scriptForm.order,
      inProgress,
    });
    if (!run) continue;
    throw partiallyAppliedError(migration, run, run.error ?? "Migration failed", {
      maintenanceMode: source.config.maintenanceMode !== false,
      commandContext,
    });
  }
}

/**
 * Check, as a deploy does while planning, that it can run the pending migrations: the requested
 * skips apply, a machine user runs the scripts, and each script bundles.
 * @param check - The pending migrations, the requested skips, and the deploy's auth, config, and environment variables
 * @returns Machine user of each namespace with a script to run, or undefined when no script runs
 */
export async function assertPendingMigrationsRunnable(
  check: PendingMigrationsRunnableCheck,
): Promise<MigrationMachineUsers | undefined> {
  const { pendingMigrations, inProgressByNamespace, source } = check;
  await assertMigrationSkipSteps(check);
  const machineUsers = resolveMigrationMachineUsers(source, pendingMigrations);
  await assertMigrationScriptsBundle(
    pendingMigrations,
    inProgressByNamespace,
    source.application.env,
    path.dirname(source.config.path),
  );
  return machineUsers;
}

/**
 * Group migrations by namespace
 * @param {PendingMigration[]} migrations - Migrations to group
 * @returns {Map<string, PendingMigration[]>} Migrations grouped by namespace
 */
export function groupMigrationsByNamespace(
  migrations: PendingMigration[],
): Map<string, PendingMigration[]> {
  const grouped = new Map<string, PendingMigration[]>();
  for (const migration of migrations) {
    const existing = grouped.get(migration.namespace) ?? [];
    existing.push(migration);
    grouped.set(migration.namespace, existing);
  }
  return grouped;
}
