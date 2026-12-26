import * as fs from "node:fs";
import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import { deploymentArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { configOf } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { resourceTrn } from "#/cli/deploy/label";
import { checkpointRepairInProgressConflict } from "#/cli/deploy/tailordb/migration-validation";
import {
  readStepsOnNextDeploy,
  type SkippableStepsOptions,
} from "#/cli/deploy/tailordb/migration-workflow";
import {
  CLIError,
  errorSummary,
  formatCommandHint,
  indentContinuation,
  isCLIError,
} from "#/cli/errors/errors";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import {
  getNamespacesWithMigrations,
  migrationConfigNotFoundError,
} from "#/cli/tailordb/migrate/config";
import {
  migrationCommandContext,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import { decideMigrationRecovery } from "#/cli/tailordb/migrate/recovery-decision";
import {
  deployMaintenanceModeRelease,
  fetchRemoteMigrationState,
  formatInProgressMigrationAction,
  inProgressMigrationActions,
  type InProgressMigrationAction,
  matchesLocalMigrationHistory,
  maintenanceModeReleaseAction,
  type MaintenanceModeRelease,
  type RemoteMigrationState,
} from "#/cli/tailordb/migrate/remote-state";
import {
  locateRemoteCheckpoint,
  missingCheckpointRecoveryHints,
  type RemoteCheckpointLocation,
} from "#/cli/tailordb/migrate/schema-checks";
import { analyzeMigrationScript } from "#/cli/tailordb/migrate/script-form";
import {
  assertValidMigrationFiles,
  getMigrationFilePath,
  getMigrationFiles,
  loadDiff,
  loadSnapshot,
  formatMigrationNumber,
  MIGRATION_FILE_VERSION_UNSUPPORTED,
  type RebaselineMarker,
} from "#/cli/tailordb/migrate/snapshot";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger, styles } from "#/cli/ui/logger";
import type { InProgressMigration, MigrationCheckpointRepair } from "#/cli/tailordb/migrate/types";

interface StatusOptions {
  configPath?: string | undefined;
  namespace?: string | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
}

interface PendingMigrationStatusInfo {
  number: number;
  label: string;
  description?: string | undefined;
}

interface MigrationStatusInfo {
  status: "ok";
  namespace: string;
  currentMigration: number;
  currentMigrationLabel: string;
  /** Reset of a checkpoint the local baseline replaced, which the next deploy asks to make once the remote schema matches `0000`; the pending migrations follow `0000`. */
  checkpointRepair?: Omit<MigrationCheckpointRepair, "namespace"> | undefined;
  pendingMigrations: PendingMigrationStatusInfo[];
  /** Migration an earlier deploy left in progress. */
  inProgressMigration?: number | undefined;
  inProgressMigrationLabel?: string | undefined;
  /**
   * How the in-progress migration ran: `steps` partly committed, which the next deploy goes on with, or
   * a `main` run whose outcome `migration resolve` settles before the next deploy.
   */
  inProgressMigrationRun?: "steps" | "main" | undefined;
  /** What the next deploy does with the steps of the in-progress migration; absent when it stops instead. */
  inProgressMigrationSteps?: InProgressMigration | undefined;
  /** Commands that continue or settle the in-progress migration. */
  inProgressMigrationActions?: InProgressMigrationAction[] | undefined;
  /** What to do when no command accepts the in-progress migration. */
  inProgressMigrationSuggestion?: string | undefined;
  /** Checkpoint a deploy's maintenance mode record names, when no migration is in progress. */
  maintenanceModeCheckpoint?: number | undefined;
  maintenanceModeCheckpointLabel?: string | undefined;
  /** Command that removes the record, taking the tables out of maintenance mode if they are in it. */
  maintenanceModeRelease?: MaintenanceModeRelease | undefined;
}

interface MigrationStatusFailure {
  status: "error";
  namespace: string;
  error: string;
}

type MigrationStatusRow = MigrationStatusInfo | MigrationStatusFailure;

function isStatusFailure(row: MigrationStatusRow): row is MigrationStatusFailure {
  return row.status === "error";
}

function formatCheckpointRecovery(
  location: RemoteCheckpointLocation,
  namespace: string,
  commandContext: MigrationCommandContext,
): string {
  if (location.kind !== "outside") return "";
  const hints = missingCheckpointRecoveryHints(
    [
      {
        namespace,
        remoteMigrationNumber: location.number,
        localLatestMigration: location.localLatestMigration,
        historyIdMismatch: location.historyIdMismatch,
        ...(location.rebaselinePending ? { rebaselinePending: location.rebaselinePending } : {}),
      },
    ],
    commandContext,
  );
  return hints.map((hint) => `\n${hint}`).join("");
}

/**
 * The deploy that resets a checkpoint the local baseline replaced, as the release of a maintenance
 * mode record: `migration resolve` and `migration sync` refuse a namespace that records another
 * migration history.
 * @param state - Remote migration state of the namespace
 * @param context - Invocation context of the current run
 * @returns The deploy, or `undefined` without a record
 */
function resettingDeployRelease(
  state: RemoteMigrationState,
  context: MigrationCommandContext,
): MaintenanceModeRelease | undefined {
  if (state.maintenanceModeCheckpoint === null) return undefined;
  return deployMaintenanceModeRelease(context);
}

/**
 * Read what the next deploy does with the steps of the migration a namespace records as in
 * progress. A script that cannot be parsed is reported as unknown.
 * @param migrationsDir - Migrations directory path
 * @param options - The migration in progress and how to reach its earlier run
 * @returns What the next deploy does, or undefined when migrate.ts has no steps to go on with
 */
async function readStatusSteps(
  migrationsDir: string,
  options: Omit<SkippableStepsOptions, "order" | "requested">,
): Promise<InProgressMigration | undefined> {
  const { namespace, migrationNumber } = options;
  const scriptPath = getMigrationFilePath(migrationsDir, migrationNumber, "migrate");
  if (!fs.existsSync(scriptPath)) return undefined;
  let form;
  try {
    form = analyzeMigrationScript(scriptPath);
  } catch (error) {
    return {
      namespace,
      migrationNumber,
      nextDeploy: "unknown",
      message: `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} is in progress, but its steps could not be read: ${errorSummary(error)}`,
    };
  }
  if (form.kind !== "steps") return undefined;
  return await readStepsOnNextDeploy({ ...options, order: form.order, requested: [] });
}

async function collectMigrationStatuses(
  deps: CliDeps,
  options: StatusOptions,
): Promise<MigrationStatusRow[]> {
  const config = configOf(await loadConfigFile(options.configPath));
  const configDir = path.dirname(config.path);

  const namespacesWithMigrations = getNamespacesWithMigrations(config, configDir);

  if (namespacesWithMigrations.length === 0) {
    throw migrationConfigNotFoundError();
  }

  const targetNamespaces = options.namespace
    ? namespacesWithMigrations.filter((ns) => ns.namespace === options.namespace)
    : namespacesWithMigrations;

  if (targetNamespaces.length === 0) {
    throw CLIError({
      code: "TAILORDB_NAMESPACE_NOT_FOUND",
      message: `Namespace "${options.namespace}" not found or does not have migrations configured`,
    });
  }

  const localStates = new Map<
    string,
    {
      migrationFiles: ReturnType<typeof getMigrationFiles>;
      descriptions: Map<number, string>;
      rebaseline: RebaselineMarker | undefined;
    }
  >();
  const localFailures = new Map<string, string>();

  for (const { namespace, migrationsDir } of targetNamespaces) {
    try {
      assertValidMigrationFiles(migrationsDir, namespace, config.path);
      const migrationFiles = getMigrationFiles(migrationsDir);
      const descriptions = new Map<number, string>();
      let rebaseline: RebaselineMarker | undefined;
      for (const file of migrationFiles) {
        if (file.type === "schema") {
          const snapshot = loadSnapshot(file.path);
          if (file.number === 0) {
            rebaseline = snapshot.rebaseline;
          }
          continue;
        }
        try {
          const diff = loadDiff(file.path);
          if (diff.description) descriptions.set(file.number, diff.description);
        } catch (error) {
          if (isCLIError(error) && error.code === MIGRATION_FILE_VERSION_UNSUPPORTED) throw error;
          // A malformed optional description must not hide migration status.
        }
      }
      localStates.set(namespace, { migrationFiles, descriptions, rebaseline });
    } catch (error) {
      localFailures.set(namespace, errorSummary(error));
    }
  }

  if (localStates.size === 0) {
    return targetNamespaces.map(({ namespace }) => ({
      status: "error",
      namespace,
      error: localFailures.get(namespace) ?? "Failed to read local migration history.",
    }));
  }

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  const commandContext = migrationCommandContext({
    configPath: options.configPath,
    workspaceId,
    profile: options.profile,
  });

  const rows: MigrationStatusRow[] = [];

  for (const { namespace, migrationsDir } of targetNamespaces) {
    if (localFailures.has(namespace)) {
      rows.push({
        status: "error",
        namespace,
        error: localFailures.get(namespace) ?? "Failed to read local migration history.",
      });
      continue;
    }
    const localState = localStates.get(namespace);
    if (!localState) {
      rows.push({
        status: "error",
        namespace,
        error: "Failed to read local migration history.",
      });
      continue;
    }
    const { migrationFiles, descriptions, rebaseline } = localState;
    const localHistoryId = rebaseline?.historyId ?? null;

    const trn = resourceTrn(workspaceId, "tailordb", namespace);
    let remoteState;
    try {
      remoteState = await fetchRemoteMigrationState(client, trn);
    } catch (error) {
      rows.push({
        status: "error",
        namespace,
        error: errorSummary(error),
      });
      continue;
    }
    const currentMigration = remoteState.number ?? 0;
    const location = locateRemoteCheckpoint(remoteState, migrationsDir, rebaseline);
    const checkpointRepair = location.kind === "inside" ? location.checkpointRepair : undefined;
    const checkpointRecovery = formatCheckpointRecovery(location, namespace, commandContext);

    if (remoteState.historyIdInvalid) {
      rows.push({
        status: "error",
        namespace,
        error: "Remote migration history ID is invalid." + checkpointRecovery,
      });
      continue;
    }
    const repairConflict = checkpointRepair
      ? checkpointRepairInProgressConflict(namespace, remoteState)
      : undefined;
    if (repairConflict) {
      rows.push({ status: "error", namespace, error: errorSummary(repairConflict) });
      continue;
    }
    const { record } = decideMigrationRecovery(remoteState);
    if (record === "unreadable") {
      rows.push({
        status: "error",
        namespace,
        error:
          "Remote in-progress migration record is invalid. The namespace metadata was edited outside the SDK. Restore the in-progress labels it recorded first.",
      });
      continue;
    }

    if (!checkpointRepair && !matchesLocalMigrationHistory(remoteState, localHistoryId)) {
      rows.push({
        status: "error",
        namespace,
        error:
          `Remote migration history ID ${remoteState.historyId ?? "<unset>"} does not match ` +
          `local migration history ID ${localHistoryId ?? "<unset>"}.` +
          checkpointRecovery,
      });
      continue;
    }

    const availableNumbers = migrationFiles
      .map((f) => f.number)
      .filter((n, i, arr) => arr.indexOf(n) === i) // deduplicate
      .toSorted((a, b) => a - b);
    const latestLocalMigration = availableNumbers.at(-1) ?? 0;
    if (!checkpointRepair && currentMigration > latestLocalMigration) {
      rows.push({
        status: "error",
        namespace,
        error:
          `Remote migration checkpoint ${formatMigrationNumber(currentMigration)} is ahead of ` +
          `the latest local migration ${formatMigrationNumber(latestLocalMigration)}.` +
          checkpointRecovery,
      });
      continue;
    }
    const pendingNumbers = availableNumbers.filter((n) => n > location.pendingAfter);

    const pendingMigrations = pendingNumbers.map((num) => ({
      number: num,
      label: formatMigrationNumber(num),
      ...(descriptions.has(num) ? { description: descriptions.get(num) } : {}),
    }));
    const inProgress = record === "covered" ? null : remoteState.inProgress;
    const inProgressSteps =
      inProgress?.kind === "steps" && inProgress.number === pendingNumbers[0]
        ? await readStatusSteps(migrationsDir, {
            client,
            workspaceId,
            namespace,
            migrationNumber: inProgress.number,
            inProgress,
            commandContext,
          })
        : undefined;
    const actions = inProgress
      ? inProgressMigrationActions({
          ...commandContext,
          nextDeploy: inProgressSteps?.nextDeploy,
          state: remoteState,
          namespace,
        })
      : [];
    const maintenanceModeRelease = checkpointRepair
      ? resettingDeployRelease(remoteState, commandContext)
      : maintenanceModeReleaseAction(remoteState, namespace, commandContext);

    rows.push({
      status: "ok",
      namespace,
      currentMigration,
      currentMigrationLabel: formatMigrationNumber(currentMigration),
      ...(checkpointRepair ? { checkpointRepair } : {}),
      pendingMigrations,
      ...(inProgress
        ? {
            inProgressMigration: inProgress.number,
            inProgressMigrationLabel: formatMigrationNumber(inProgress.number),
            inProgressMigrationRun: inProgress.kind,
            ...(inProgressSteps ? { inProgressMigrationSteps: inProgressSteps } : {}),
            inProgressMigrationActions: actions,
            ...(actions.length === 0
              ? {
                  inProgressMigrationSuggestion:
                    "The in-progress migration is not the one after the checkpoint. Restore the label that was changed outside the SDK.",
                }
              : {}),
          }
        : {}),
      ...(maintenanceModeRelease
        ? {
            maintenanceModeCheckpoint: remoteState.maintenanceModeCheckpoint ?? undefined,
            maintenanceModeCheckpointLabel: formatMigrationNumber(
              remoteState.maintenanceModeCheckpoint ?? 0,
            ),
            maintenanceModeRelease,
          }
        : {}),
    });
  }

  return rows;
}

function printMigrationStatuses(rows: MigrationStatusRow[]): void {
  for (const row of rows) {
    logger.newline();
    logger.info(`Namespace: ${styles.bold(row.namespace)}`);
    if (isStatusFailure(row)) {
      logger.error(`  Migration status error: ${indentContinuation(row.error, 2)}`);
      continue;
    }
    logger.log(`  Current migration: ${styles.bold(row.currentMigrationLabel)}`);
    if (row.checkpointRepair) {
      const { from, to, fromHistoryId, toHistoryId } = row.checkpointRepair;
      logger.log(
        `  Checkpoint reset: the next deploy checks that the remote schema matches ${formatMigrationNumber(to)}, then asks to reset the checkpoint ${formatMigrationNumber(from)} → ${formatMigrationNumber(to)} and the migration history ID ${fromHistoryId ?? "<unset>"} → ${toHistoryId}`,
      );
    }
    if (row.inProgressMigrationLabel) {
      logger.log(
        row.inProgressMigrationRun === "main"
          ? `  In progress: ${styles.bold(row.inProgressMigrationLabel)} (the outcome of its run is not settled)`
          : `  In progress: ${styles.bold(row.inProgressMigrationLabel)} (partially applied)`,
      );
      const steps = row.inProgressMigrationSteps;
      if (steps) logger.log(`    ${indentContinuation(steps.message, 4)}`);
      if (steps?.suggestion) logger.log(`    ${steps.suggestion}`);
      for (const action of row.inProgressMigrationActions ?? []) {
        logger.log(`    ${formatInProgressMigrationAction(action)}`);
      }
      if (row.inProgressMigrationSuggestion) {
        logger.log(`    ${row.inProgressMigrationSuggestion}`);
      }
    }

    if (row.maintenanceModeRelease) {
      const label = styles.bold(row.maintenanceModeCheckpointLabel ?? "");
      logger.log(
        row.maintenanceModeCheckpoint === row.currentMigration
          ? `  Maintenance mode: tables left in maintenance mode at checkpoint ${label}`
          : `  Maintenance mode: a record names checkpoint ${label}, not the current checkpoint`,
      );
      logger.log(`    Release: ${formatCommandHint(row.maintenanceModeRelease)}`);
      if (row.maintenanceModeRelease.fallback) {
        logger.log(
          `    If the deploy stops with MIGRATION_REMOTE_DRIFT: ${formatCommandHint(row.maintenanceModeRelease.fallback)}`,
        );
      }
    }

    if (row.pendingMigrations.length > 0) {
      logger.log("  Pending migrations:");
      for (const pending of row.pendingMigrations) {
        if (pending.description) {
          logger.log(`    - ${pending.label}: ${pending.description}`);
        } else {
          logger.log(`    - ${pending.label}`);
        }
      }
    } else {
      logger.log("  Pending migrations: (none)");
    }
  }

  logger.newline();
}

/**
 * Show migration status for TailorDB namespaces
 * @param {CliDeps} deps - Platform access
 * @param {StatusOptions} options - Command options
 */
async function status(deps: CliDeps, options: StatusOptions): Promise<void> {
  logBetaWarning("tailordb migration");

  const rows = await collectMigrationStatuses(deps, options);
  if (logger.jsonMode) {
    logger.out(rows);
  } else {
    printMigrationStatuses(rows);
  }

  const failures = rows.filter(isStatusFailure);
  if (failures.length > 0) {
    const namespaces = failures.map((f) => f.namespace).join(", ");
    throw CLIError({
      code: "MIGRATION_STATUS_FAILED",
      message: `Migration status check failed for ${failures.length} namespace${failures.length === 1 ? "" : "s"}: ${namespaces}`,
    });
  }
}

export const statusCommand = defineAppCommand({
  name: "status",
  description:
    "Show the current migration status for TailorDB namespaces, including applied and pending migrations.",
  notes:
    "For a multi-step migration in progress, the output also says which step the next deploy resumes at, or which completed steps it runs again (`inProgressMigrationSteps` with `--json`).\n\nLocal migration files are checked for a valid layout (numbering and required files in each migration directory) and a compatible format version, and deployed migration history IDs must match the local baseline. A namespace still at the checkpoint and migration history ID that the local baseline replaced is reported with the reset to 0000 that the next deploy asks to make once the remote schema matches 0000, and its pending migrations are those after 0000. Invalid or incompatible files, history mismatches, a remote checkpoint ahead of the latest local migration, an in-progress record (even one the checkpoint already passed) at a checkpoint the next deploy would reset, and metadata lookup failures are reported per namespace and make the command exit non-zero; only a not-yet-deployed namespace is treated as having no applied migrations.",
  args: z.strictObject({
    ...deploymentArgs,
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "Target TailorDB namespace (shows all namespaces if not specified)",
    }),
  }),
  run: async (args) => {
    await status(cliDeps(args), {
      configPath: args.config,
      namespace: args.namespace,
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });
  },
});
