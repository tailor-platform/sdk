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
import { loadConfigFile, type LoadedConfigFile } from "#/cli/config/config-loader";
import { withWorkspaceDeployLock } from "#/cli/deploy/deploy-lock";
import { printDeployLockWait } from "#/cli/deploy/deploy-lock-output";
import { localTailorDBTriggerNamespace } from "#/cli/deploy/executor";
import { resourceTrn } from "#/cli/deploy/label";
import { keptResourceLines } from "#/cli/deploy/protected-resources";
import { clearMaintenanceModeRecord, updateMigrationLabel } from "#/cli/deploy/tailordb/migration";
import { CLIError, formatCommandHint } from "#/cli/errors/errors";
import { untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import {
  definePluginExecutors,
  loadExecutorDefinitions,
  loadTailorDBTypes,
} from "#/cli/services/project-loader";
import {
  getNamespacesWithMigrations,
  selectTargetNamespace,
  type NamespaceWithMigrations,
} from "#/cli/tailordb/migrate/config";
import { formatMigrationDiff, hasChanges } from "#/cli/tailordb/migrate/diff-calculator";
import {
  formatMigrationGenerateHint,
  migrationCommandContext,
  migrationContextArgs,
} from "#/cli/tailordb/migrate/hints";
import { parseMigrationNumberArg } from "#/cli/tailordb/migrate/migration-number";
import {
  assertLocalMigrationHistory,
  assertNoMigrationInProgress,
  fetchRemoteMigrationState,
} from "#/cli/tailordb/migrate/remote-state";
import {
  assertMigrationNumberExists,
  assertValidMigrationFiles,
  compareLocalTypesWithSnapshot,
  createSnapshotFromLocalTypes,
  formatMigrationNumber,
  reconstructSnapshotFromMigrations,
} from "#/cli/tailordb/migrate/snapshot";
import { handlePreconditionViolation } from "#/cli/tailordb/migrate/types";
import { subscribesToEvents } from "#/cli/tailordb/publish-events";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger, styles } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { applySnapshotPlan, planSnapshotApply } from "./snapshot-apply";
import type { KeptResource } from "#/cli/deploy/protection-label";
import type { OperatorClient } from "#/cli/platform/client";
import type { NormalizedSchemaSnapshot } from "#/cli/tailordb/migrate/snapshot";
import type { GenerateAllManifestsOptions } from "#/cli/tailordb/migrate/snapshot-manifest";

interface SyncOptions {
  configPath?: string | undefined;
  number: string;
  namespace?: string | undefined;
  yes?: boolean | undefined;
  force: boolean;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  lockWaitTimeoutMs: number;
}

/**
 * Verify that replaying the full migration history reproduces the current
 * local table definitions, before anything is sent to the remote.
 *
 * Sync force-applies a snapshot reconstructed from the migration history, so
 * the history itself must be trustworthy. When the reconstruction at the
 * latest migration does not match the schema defined in the local table files,
 * either the migration files were edited incorrectly or a schema change has
 * not been recorded as a migration yet — and overwriting the remote with an
 * unverified snapshot could destroy data. Fails before any RPC is issued.
 *
 * Returns the manifest generation options deploy would use for this
 * namespace (executor-driven publishRecordEvents, namespace gqlOperations,
 * and the local tables whose order the manifests follow), so the synced
 * manifests match what deploy produces.
 * @param loaded - Loaded config file
 * @param target - Namespace whose migration history is being synced
 * @returns Options for `generateAllTypeManifestsFromSnapshot`
 */
export async function assertMigrationsReproduceLocalTypes(
  loaded: LoadedConfigFile,
  target: NamespaceWithMigrations,
): Promise<GenerateAllManifestsOptions> {
  const config = configOf(loaded);
  const { services: application, pluginManager } = await defineConfigFileServices(loaded);

  const tailordbService = application.tailorDBServices.find(
    (s) => s.namespace === target.namespace,
  );
  if (!tailordbService) {
    throw CLIError({
      code: "TAILORDB_NAMESPACE_NOT_FOUND",
      message: `No TailorDB service found for namespace "${target.namespace}"`,
    });
  }
  // Load every namespace (not just the target): plugin executors are
  // registered while tables load, and may trigger on the target's tables.
  await loadTailorDBTypes(application.tailorDBServices, { checkTypeNamesOf: undefined });

  // Plugin-generated executor files must be loaded too, or publishRecordEvents
  // would be applied as false for the tables their record triggers depend on.
  const { executorService, pluginExecutorFiles } = definePluginExecutors({
    executorService: application.executorService,
    pluginManager,
    tailorDBServices: application.tailorDBServices,
    configPath: config.path,
  });
  await loadExecutorDefinitions(executorService, pluginExecutorFiles);
  const executorUsedTables = new Set<string>();
  for (const executor of Object.values(executorService?.executors ?? {})) {
    if (!subscribesToEvents(executor) || executor.trigger.kind !== "tailordb") continue;
    if (localTailorDBTriggerNamespace(application, executor.trigger) === target.namespace) {
      executorUsedTables.add(executor.trigger.tableName);
    }
  }
  const currentSnapshot = createSnapshotFromLocalTypes(tailordbService.types, target.namespace);
  const manifestOptions: GenerateAllManifestsOptions = {
    executorUsedTables,
    namespaceGqlOperations: tailordbService.config.gqlOperations,
    localTables: currentSnapshot.tables,
  };

  const latestSnapshot = reconstructSnapshotFromMigrations(target.migrationsDir);
  if (!latestSnapshot) {
    return manifestOptions; // No migrations at all — reported by the caller's snapshot check.
  }
  const diff = compareLocalTypesWithSnapshot(
    latestSnapshot,
    currentSnapshot.tables,
    target.namespace,
  );
  if (!hasChanges(diff)) {
    return manifestOptions;
  }

  logger.error(
    `Migration history does not reproduce the current local schema for namespace ${styles.bold(target.namespace)}:`,
  );
  logger.log(formatMigrationDiff(diff));
  logger.newline();
  logger.info("This usually means one of the following:");
  logger.info(
    "  - Migration files were edited and replaying them no longer matches the table definitions — fix the migration files.",
    { mode: "plain" },
  );
  logger.info(
    `  - Table definitions changed without a new migration — run ${formatMigrationGenerateHint(config.path)} first.`,
    { mode: "plain" },
  );
  logger.newline();
  throw CLIError({
    code: "MIGRATION_HISTORY_MISMATCH",
    message:
      "Refusing to continue: the migration history must reproduce the current local schema before it can be applied to the remote.",
    suggestion: "Generate a migration for the pending schema changes first.",
  });
}

type SyncResult = {
  changed: boolean;
  workspaceId: string;
  namespace: string;
  previousMigrationNumber: number | null;
  migrationNumber: number;
  historyId: string | null;
  tables: { created: string[]; updated: string[]; deleted: string[] };
  gqlPermissions: { set: string[]; deleted: string[] };
  /** Protected tables and GraphQL permissions left in place; left out when there are none. */
  kept?: KeptResource[];
};

/**
 * Sync remote TailorDB schema to a specific migration snapshot.
 *
 * Reconstructs the schema state at `<number>` from `0000/schema.json` + diffs,
 * then issues create/update/delete RPCs so the remote matches that snapshot.
 * Updates the migration label to `<number>` on success. Before any remote
 * mutation, verifies that the migration history reproduces the current local
 * table definitions (see {@link assertMigrationsReproduceLocalTypes}).
 *
 * Intended for recovering from drift introduced by `deploy --no-schema-check`,
 * and for moving a checkpoint that `deploy` refuses as not in the local
 * migration history back to that history on purpose.
 * @param deps - Platform access
 * @param options - Command options
 * @returns What the sync sent to the remote, and whether it changed anything
 */
async function sync(deps: CliDeps, options: SyncOptions): Promise<SyncResult> {
  logBetaWarning("tailordb migration");

  const targetVersion = parseMigrationNumberArg(options.number);

  const loaded = await loadConfigFile(options.configPath);
  const config = configOf(loaded);
  const configDir = path.dirname(config.path);
  const namespacesWithMigrations = getNamespacesWithMigrations(config, configDir);
  const target = selectTargetNamespace(namespacesWithMigrations, options.namespace);

  assertValidMigrationFiles(target.migrationsDir, target.namespace, config.path);

  const latest = assertMigrationNumberExists(target.migrationsDir, targetVersion);

  const snapshot = reconstructSnapshotFromMigrations(target.migrationsDir, targetVersion);
  if (!snapshot) {
    throw CLIError({
      code: "MIGRATION_BASELINE_NOT_FOUND",
      message: `No initial schema snapshot found in ${target.migrationsDir}. Expected 0000/schema.json.`,
      suggestion: "Create the initial schema snapshot first.",
    });
  }

  const manifestOptions = await assertMigrationsReproduceLocalTypes(loaded, target);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
    clientOptions: { createsPlannedResources: true },
  });

  return await withWorkspaceDeployLock(
    {
      deps,
      profile: options.profile,
      client,
      workspaceId,
      operation: "tailordb migration sync",
      lockWaitTimeoutMs: options.lockWaitTimeoutMs,
      onWaiting: printDeployLockWait,
    },
    () =>
      syncLocked({
        options,
        target,
        targetVersion,
        latest,
        snapshot,
        manifestOptions,
        client,
        workspaceId,
      }),
  );
}

type LockedSync = {
  options: SyncOptions;
  target: NamespaceWithMigrations;
  targetVersion: number;
  latest: number;
  snapshot: NormalizedSchemaSnapshot;
  manifestOptions: GenerateAllManifestsOptions;
  client: OperatorClient;
  workspaceId: string;
};

async function syncLocked(params: LockedSync): Promise<SyncResult> {
  const { options, target, targetVersion, latest, snapshot, manifestOptions, client, workspaceId } =
    params;
  const trn = resourceTrn(workspaceId, "tailordb", target.namespace);
  const currentState = await fetchRemoteMigrationState(client, trn);
  const commandContext = migrationCommandContext({
    configPath: options.configPath,
    workspaceId,
    profile: options.profile,
  });
  assertNoMigrationInProgress(currentState, target.namespace, commandContext);
  const historyId = snapshot.rebaseline?.historyId;
  const historyOverwrite = assertLocalMigrationHistory({
    state: currentState,
    localHistoryId: historyId ?? null,
    namespace: target.namespace,
    code: "MIGRATION_SYNC_HISTORY_MISMATCH",
    force: options.force,
  });
  const current = currentState.number;
  const plan = await planSnapshotApply({
    client,
    workspaceId,
    namespace: target.namespace,
    snapshot,
  });
  const { creates, updates, deletes, desiredGqlPermissions, gqlPermissionDeletes } = plan;

  logger.newline();
  logger.info(`Namespace: ${styles.bold(target.namespace)}`);
  logger.log(
    `  Current migration: ${current === null ? "<unset>" : styles.bold(formatMigrationNumber(current))}`,
  );
  logger.log(`  Target migration: ${styles.bold(formatMigrationNumber(targetVersion))}`);
  logger.log(`  Tables to create: ${styles.bold(String(creates.length))}`);
  logger.log(`  Tables to update: ${styles.bold(String(updates.length))}`);
  logger.log(`  Tables to delete: ${styles.bold(String(deletes.length))}`);
  logger.log(`  GQL permissions to set: ${styles.bold(String(desiredGqlPermissions.length))}`);
  logger.log(`  GQL permissions to delete: ${styles.bold(String(gqlPermissionDeletes.length))}`);
  for (const line of keptResourceLines(plan.kept)) logger.log(line);
  logger.newline();

  if (historyOverwrite) {
    logger.warn(historyOverwrite);
    logger.newline();
  }

  const totalOps =
    creates.length +
    updates.length +
    deletes.length +
    desiredGqlPermissions.length +
    gqlPermissionDeletes.length;
  if (totalOps === 0) {
    // Reachable only when the snapshot holds no tables and remote none but protected
    // ones; the label may still be stale, so the sync proceeds to update it.
    logger.info("No tables to apply; only the migration label will be updated.");
  } else {
    logger.warn(
      "This operation will overwrite remote TailorDB tables to match the selected snapshot.",
    );
    if (deletes.length > 0) {
      logger.warn("Existing data in deleted tables will be lost.");
    }
    logger.newline();
  }

  logger.warn(
    "Sync never runs migrate.ts scripts; it only applies the schema snapshot and moves the migration label.",
  );
  logger.newline();

  if (current !== null && targetVersion < current) {
    logger.warn(
      `Migrations ${formatMigrationNumber(targetVersion + 1)}–${formatMigrationNumber(
        current,
      )} will become pending again and re-execute on the next deploy, including their migrate.ts scripts. Make sure those scripts are idempotent (safe to re-run).`,
    );
    logger.newline();
  } else if (current !== null && targetVersion > current) {
    logger.warn(
      `Moving the migration label forwards (${formatMigrationNumber(current)} → ${formatMigrationNumber(
        targetVersion,
      )}): migrate.ts scripts for migrations ${formatMigrationNumber(current + 1)}–${formatMigrationNumber(
        targetVersion,
      )} will not run on the next deploy.`,
    );
    logger.newline();
  }

  if (!options.yes) {
    const confirmation = await prompt.confirm({
      message: `Continue and set migration label to ${formatMigrationNumber(targetVersion)}?`,
      default: false,
    });
    if (!confirmation) {
      throw CLIError({ code: "MIGRATION_SYNC_CANCELLED", message: "Migration sync cancelled." });
    }
    logger.newline();
  }

  try {
    await applySnapshotPlan({
      client,
      workspaceId,
      namespace: target.namespace,
      snapshot,
      manifestOptions,
      plan,
      keepsRemoteIndexOrder: false,
    });
  } catch (error) {
    handlePreconditionViolation(error, {
      requiredFieldHasNullValues:
        "The target snapshot marks a field as required, but existing remote records have no value for it. " +
        "Fill in those records first (for example with `tailor query --engine sql`), then run the sync again.",
      enumValueInUse:
        "The target snapshot removes enum values that existing remote records still hold. " +
        "Change those records to a value the field keeps first (for example with `tailor query --engine sql`), then run the sync again.",
    });
  }

  const removesMaintenanceRecord = currentState.maintenanceModeCheckpoint !== null;
  if (removesMaintenanceRecord) {
    await clearMaintenanceModeRecord(client, workspaceId, target.namespace);
  }
  const labelChanged = await updateMigrationLabel(
    client,
    workspaceId,
    target.namespace,
    targetVersion,
    historyId,
  );

  logger.success(
    `Synced namespace ${styles.bold(target.namespace)} to migration ${styles.bold(formatMigrationNumber(targetVersion))}.`,
  );

  if (targetVersion < latest) {
    logger.newline();
    const deployHint = formatCommandHint({
      command: "tailor",
      args: ["deploy", ...migrationContextArgs(commandContext)],
    });
    logger.info(
      `Run ${deployHint} to apply migrations ${formatMigrationNumber(
        targetVersion + 1,
      )}–${formatMigrationNumber(latest)} from the working tree.`,
    );
  }
  return {
    changed: totalOps > 0 || labelChanged || removesMaintenanceRecord,
    workspaceId,
    namespace: target.namespace,
    previousMigrationNumber: current,
    migrationNumber: targetVersion,
    historyId: historyId ?? null,
    tables: { created: creates, updated: updates, deleted: deletes },
    gqlPermissions: {
      set: desiredGqlPermissions.map(({ typeName }) => typeName),
      deleted: gqlPermissionDeletes.map(({ typeName }) => typeName),
    },
    ...(plan.kept.length > 0 && { kept: plan.kept }),
  };
}

export const syncCommand = defineAppCommand({
  name: "sync",
  description:
    "Sync remote TailorDB schema and checkpoint to a local migration snapshot to recover from schema drift or a checkpoint outside the local history.",
  notes: `The command refuses to run when the namespace records a migration history ID other than the local one, or one that cannot be read, unless the namespace has neither a checkpoint nor a history ID yet. \`--force\` overwrites the tables and that history ID with those of the local history, and still asks for confirmation unless \`--yes\` is given.`,
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
    ...workspaceDeployLockArgs,
    number: arg(z.string(), {
      positional: true,
      description: "Migration number to sync to (e.g., 0001 or 1; 0 targets the baseline snapshot)",
    }),
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "Target TailorDB namespace (required if multiple namespaces exist)",
    }),
    force: arg(z.boolean().default(false), {
      description:
        "Proceed even when the namespace records a migration history ID other than the local one",
    }),
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const synced = await sync(cliDeps(args), {
        configPath: args.config,
        number: args.number,
        namespace: args.namespace,
        yes: args.yes,
        force: args.force,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        lockWaitTimeoutMs: deployLockWaitTimeout(args),
      });
      printMutationResult(synced);
    }),
});
