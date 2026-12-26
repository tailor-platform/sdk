import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import {
  confirmationArgs,
  deployLockWaitTimeout,
  deploymentArgs,
  workspaceDeployLockArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { configOf, defineConfigFileServices } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { withWorkspaceDeployLock } from "#/cli/deploy/deploy-lock";
import { printDeployLockWait } from "#/cli/deploy/deploy-lock-output";
import { resourceTrn } from "#/cli/deploy/label";
import { updateMigrationLabel } from "#/cli/deploy/tailordb/migration";
import { CLIError, formatCommandHint } from "#/cli/errors/errors";
import { untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { loadFilesWithIgnores } from "#/cli/services/file-loader";
import { loadTailorDBTypes } from "#/cli/services/project-loader";
import { getNamespacesWithMigrations, selectTargetNamespace } from "#/cli/tailordb/migrate/config";
import { formatMigrationDiff, hasChanges } from "#/cli/tailordb/migrate/diff-calculator";
import { captureFileState, captureMigrationFileState } from "#/cli/tailordb/migrate/file-state";
import {
  formatMigrationGenerateHint,
  formatNamespaceMigrationHint,
  migrationCommandContext,
  migrationContextArgs,
  type MigrationSubcommandArgs,
} from "#/cli/tailordb/migrate/hints";
import {
  assertNoMaintenanceModeRecord,
  assertNoMigrationInProgress,
  fetchRemoteMigrationState,
  migrationHistoryMismatchError,
} from "#/cli/tailordb/migrate/remote-state";
import {
  formatRemoteVerificationResults,
  toTailorDBDeployInput,
  verifyRemoteSchema,
} from "#/cli/tailordb/migrate/schema-checks";
import {
  assertValidMigrationFiles,
  compareLocalTypesWithSnapshot,
  createSnapshotFromLocalTypes,
  formatMigrationNumber,
  getLatestMigrationNumber,
  getMigrationFilePath,
  loadSnapshot,
  MIGRATION_FILE_NAMES,
  MIGRATION_NUMBER_PATTERN,
  reconstructSnapshotFromMigrations,
  SCHEMA_SNAPSHOT_VERSION,
  type NormalizedSchemaSnapshot,
  type RebaselineMarker,
} from "#/cli/tailordb/migrate/snapshot";
import { createMigrationHistoryId } from "#/cli/tailordb/migrate/types";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger, styles } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { generateSchemaFile } from "./template-generator";

interface RebaselineOptions {
  configPath?: string | undefined;
  namespace?: string | undefined;
  yes?: boolean | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  lockWaitTimeoutMs: number;
}

const MIGRATION_ARTIFACT_NAMES = new Set(Object.values(MIGRATION_FILE_NAMES));

async function activateBaseline(
  migrationsDir: string,
  snapshot: NormalizedSchemaSnapshot,
  namespace: string,
  rebaseline: RebaselineMarker,
): Promise<void> {
  const resolvedMigrationsDir = await fsPromises.realpath(migrationsDir);
  const parentDir = path.dirname(resolvedMigrationsDir);
  const baseName = path.basename(resolvedMigrationsDir);
  const stagingDir = await fsPromises.mkdtemp(path.join(parentDir, `.${baseName}-rebaseline-`));
  const backupDir = `${stagingDir}-previous`;
  let movedLiveDirectory = false;
  let activatedStagingDirectory = false;

  try {
    await fsPromises.cp(resolvedMigrationsDir, stagingDir, { recursive: true });
    for (const entry of await fsPromises.readdir(stagingDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !MIGRATION_NUMBER_PATTERN.test(entry.name)) continue;
      const entryPath = path.join(stagingDir, entry.name);
      const childNames = await fsPromises.readdir(entryPath);
      if (!childNames.some((childName) => MIGRATION_ARTIFACT_NAMES.has(childName))) continue;
      await fsPromises.rm(entryPath, { recursive: true, force: true });
    }
    const stagedSnapshot = {
      ...snapshot,
      namespace,
      version: SCHEMA_SNAPSHOT_VERSION,
      createdAt: new Date().toISOString(),
      rebaseline,
    };
    const result = await generateSchemaFile(stagedSnapshot, stagingDir, 0);
    loadSnapshot(result.filePath);

    await fsPromises.rename(resolvedMigrationsDir, backupDir);
    movedLiveDirectory = true;
    try {
      await fsPromises.rename(stagingDir, resolvedMigrationsDir);
      activatedStagingDirectory = true;
    } catch (error) {
      await fsPromises.rename(backupDir, resolvedMigrationsDir);
      movedLiveDirectory = false;
      throw error;
    }

    try {
      await fsPromises.rm(backupDir, { recursive: true, force: true });
    } catch (error) {
      logger.warn(
        `The previous migration directory remains at ${backupDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    movedLiveDirectory = false;
  } finally {
    if (fs.existsSync(stagingDir)) {
      await fsPromises.rm(stagingDir, { recursive: true, force: true });
    }
    if (!activatedStagingDirectory && movedLiveDirectory && fs.existsSync(backupDir)) {
      await fsPromises.rename(backupDir, resolvedMigrationsDir);
    }
  }
}

type RebaselineResult = {
  changed: true;
  workspaceId: string;
  namespace: string;
  historyId: string;
  replacedHistoryId: string | null;
  replacedLatestMigration: number;
  schemaPath: string;
};

async function rebaseline(deps: CliDeps, options: RebaselineOptions): Promise<RebaselineResult> {
  logBetaWarning("tailordb migration");

  const loaded = await loadConfigFile(options.configPath);
  const config = configOf(loaded);
  const configDir = path.dirname(config.path);
  const target = selectTargetNamespace(
    getNamespacesWithMigrations(config, configDir),
    options.namespace,
  );
  const generateFirstSuggestion = `First run ${formatMigrationGenerateHint(config.path)}.`;

  assertValidMigrationFiles(target.migrationsDir, target.namespace, config.path);
  const latestSnapshot = reconstructSnapshotFromMigrations(target.migrationsDir);
  if (!latestSnapshot) {
    throw CLIError({
      code: "MIGRATION_HISTORY_NOT_FOUND",
      message: `No migration history found for namespace "${target.namespace}".`,
      suggestion: generateFirstSuggestion,
    });
  }
  const latestMigration = getLatestMigrationNumber(target.migrationsDir);
  const currentHistoryId =
    reconstructSnapshotFromMigrations(target.migrationsDir, 0)?.rebaseline?.historyId ?? null;
  const initialFileState = captureMigrationFileState([target])[target.namespace];

  const { services: application } = await defineConfigFileServices(loaded);
  await loadTailorDBTypes(application.tailorDBServices, { checkTypeNamesOf: undefined });
  const targetService = application.tailorDBServices.find(
    (service) => service.namespace === target.namespace,
  );
  if (!targetService) {
    throw CLIError({
      code: "TAILORDB_NAMESPACE_NOT_FOUND",
      message: `No TailorDB service found for namespace "${target.namespace}"`,
    });
  }

  const assertLocalTypesReady = (): void => {
    const currentSnapshot = createSnapshotFromLocalTypes(targetService.types, target.namespace);
    const localDiff = compareLocalTypesWithSnapshot(
      latestSnapshot,
      currentSnapshot.tables,
      target.namespace,
    );
    if (hasChanges(localDiff)) {
      logger.error(
        `Migration history does not reproduce the current local schema for namespace ${styles.bold(target.namespace)}:`,
      );
      logger.log(formatMigrationDiff(localDiff));
      throw CLIError({
        code: "MIGRATION_HISTORY_MISMATCH",
        message:
          "Refusing to re-baseline: the migration history must reproduce the current local schema.",
        suggestion: generateFirstSuggestion,
      });
    }
  };
  const localSourceFiles = (): string[] => [
    config.path,
    ...loadFilesWithIgnores(targetService.config, configDir),
  ];
  assertLocalTypesReady();
  const initialLocalFileState = captureFileState(localSourceFiles());

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  const commandContext = migrationCommandContext({
    configPath: config.path,
    workspaceId,
    profile: options.profile,
  });
  const migrationHint = (subcommand: MigrationSubcommandArgs): string =>
    formatNamespaceMigrationHint({ ...commandContext, subcommand, namespace: target.namespace });
  const syncBaselineSuggestion = `Run ${migrationHint(["sync", formatMigrationNumber(0), "--force"])}`;
  const latestLabel = formatMigrationNumber(latestMigration);
  const syncToLatestSuggestion = (...flags: string[]): string =>
    `run ${migrationHint(["sync", latestLabel, ...flags])}, which removes the fields that migration does not have and deletes the tables it does not have together with their data, then run this command again.`;
  const adoptLocalHistory = syncToLatestSuggestion("--force");
  const rerunSuggestion = "Run the command again.";
  const deploySuggestion = `after resolving the connection error, deploy with schema checks enabled by running ${formatCommandHint(
    { command: "tailor", args: ["deploy", ...migrationContextArgs(commandContext)] },
  )}.`;

  const assertConnectedWorkspaceReady = async (
    expectedHistoryId: string | null,
    phase: "initial" | "confirmation",
  ): Promise<void> => {
    const remoteState = await fetchRemoteMigrationState(
      client,
      resourceTrn(workspaceId, "tailordb", target.namespace),
    );
    assertNoMigrationInProgress(remoteState, target.namespace, commandContext);
    assertNoMaintenanceModeRecord(remoteState, target.namespace, commandContext);
    const remoteMigration = remoteState.number;
    if (remoteMigration !== latestMigration) {
      const actual = remoteMigration === null ? "<unset>" : formatMigrationNumber(remoteMigration);
      throw CLIError({
        code: "REBASELINE_CHECKPOINT_BEHIND",
        message: `The connected workspace must be at the latest migration ${formatMigrationNumber(latestMigration)} before re-baselining; current checkpoint is ${actual}.`,
      });
    }
    if (remoteState.historyIdInvalid) {
      throw CLIError({
        code: "REBASELINE_REMOTE_HISTORY_INVALID",
        message:
          "Refusing to re-baseline: the connected workspace has an invalid migration history marker.",
        suggestion:
          phase === "confirmation"
            ? rerunSuggestion
            : `To replace the marker with the local migration history, ${adoptLocalHistory}`,
      });
    }
    if (remoteState.historyId !== expectedHistoryId) {
      throw phase === "confirmation"
        ? CLIError({
            code: "REBASELINE_STATE_CHANGED",
            message:
              "The connected workspace migration history changed while waiting for confirmation.",
            suggestion: rerunSuggestion,
          })
        : migrationHistoryMismatchError({
            state: remoteState,
            localHistoryId: expectedHistoryId,
            namespace: target.namespace,
            code: "REBASELINE_REMOTE_HISTORY_MISMATCH",
            suggestion: `Run this command from a checkout of the migration history that was deployed to the workspace. To replace that history with the local one on purpose, ${adoptLocalHistory}`,
          });
    }

    const remoteResults = await verifyRemoteSchema(client, workspaceId, [target], config, [
      toTailorDBDeployInput(targetService),
    ]);
    const remoteResult = remoteResults[0];
    if (
      !remoteResult ||
      remoteResult.remoteMigrationNumber !== latestMigration ||
      remoteResult.hasDrift ||
      remoteResult.checkpointMissingLocal
    ) {
      if (remoteResult?.hasDrift) {
        logger.error("Remote schema drift detected:");
        logger.log(formatRemoteVerificationResults(remoteResults));
      }
      throw CLIError({
        code: "REBASELINE_REMOTE_SCHEMA_MISMATCH",
        message:
          "Refusing to re-baseline: the connected workspace remote schema must match the latest migration.",
        suggestion:
          phase === "confirmation"
            ? rerunSuggestion
            : `Run ${migrationHint(["status"])} to compare the workspace with the local migration history. ` +
              `To rewrite the workspace's tables to the latest migration, ${syncToLatestSuggestion()}`,
      });
    }
  };

  const replaceHistory = async (): Promise<RebaselineResult> => {
    await assertConnectedWorkspaceReady(currentHistoryId, "initial");

    logger.newline();
    logger.warn(`This will replace the migration history for ${styles.bold(target.namespace)}.`);
    logger.log(`  Latest migration: ${formatMigrationNumber(latestMigration)}`);
    logger.log("  New history: 0000/schema.json only");
    logger.log("  migrate.ts and db.ts files will disappear from the working tree.");
    logger.log(
      "  Committed migration files will remain in Git history. Preserve any uncommitted files before continuing.",
    );
    logger.log("  Every other environment must already be at the latest migration.");
    logger.log("  The connected workspace checkpoint will be reset to 0000.");
    logger.newline();

    if (!options.yes) {
      const confirmed = await prompt.confirm({
        message: "Re-baseline this migration history and reset the connected workspace checkpoint?",
        default: false,
      });
      if (!confirmed) {
        throw CLIError({
          code: "REBASELINE_CANCELLED",
          message: "Migration re-baseline cancelled.",
        });
      }
    }

    assertValidMigrationFiles(target.migrationsDir, target.namespace, config.path);
    const currentFileState = captureMigrationFileState([target])[target.namespace];
    if (currentFileState !== initialFileState) {
      throw CLIError({
        code: "REBASELINE_STATE_CHANGED",
        message: "Migration files changed while waiting for confirmation.",
        suggestion: rerunSuggestion,
      });
    }
    if (captureFileState(localSourceFiles()) !== initialLocalFileState) {
      throw CLIError({
        code: "REBASELINE_STATE_CHANGED",
        message: "Local TailorDB table or config files changed.",
        suggestion: rerunSuggestion,
      });
    }
    assertLocalTypesReady();
    await assertConnectedWorkspaceReady(currentHistoryId, "confirmation");

    const rebaselineMarker: RebaselineMarker = {
      historyId: createMigrationHistoryId(),
      replacedHistoryId: currentHistoryId,
      replacedLatestMigration: latestMigration,
    };
    await activateBaseline(
      target.migrationsDir,
      latestSnapshot,
      target.namespace,
      rebaselineMarker,
    );
    try {
      await updateMigrationLabel(
        client,
        workspaceId,
        target.namespace,
        0,
        rebaselineMarker.historyId,
      );
    } catch (error) {
      throw CLIError({
        code: "REBASELINE_CHECKPOINT_UPDATE_FAILED",
        message:
          "The local migration history was re-baselined, but the connected workspace checkpoint could not be updated.",
        suggestion: `${syncBaselineSuggestion}, or ${deploySuggestion}`,
        cause: error,
      });
    }

    logger.success(
      `Re-baselined ${styles.bold(target.namespace)} and reset the connected workspace checkpoint to 0000.`,
    );
    return {
      changed: true,
      workspaceId,
      namespace: target.namespace,
      ...rebaselineMarker,
      schemaPath: getMigrationFilePath(target.migrationsDir, 0, "schema"),
    };
  };
  return await withWorkspaceDeployLock(
    {
      deps,
      profile: options.profile,
      client,
      workspaceId,
      operation: "tailordb migration rebaseline",
      lockWaitTimeoutMs: options.lockWaitTimeoutMs,
      onWaiting: printDeployLockWait,
    },
    replaceHistory,
  );
}

export const rebaselineCommand = defineAppCommand({
  name: "rebaseline",
  description: "Collapse the full migration history into a new 0000 baseline.",
  notes: `Re-baselining removes migrations after 0000 from the working tree, records a new migration history ID, and resets the connected workspace checkpoint without changing its schema or data. Every environment must already have applied the latest migration before you run this command.`,
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
    ...workspaceDeployLockArgs,
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "Target TailorDB namespace (required if multiple namespaces exist)",
    }),
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const rebaselined = await rebaseline(cliDeps(args), {
        configPath: args.config,
        namespace: args.namespace,
        yes: args.yes,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        lockWaitTimeoutMs: deployLockWaitTimeout(args),
      });
      printMutationResult(rebaselined);
    }),
});
