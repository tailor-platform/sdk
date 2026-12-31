import { errorToJson } from "#/cli/errors/error-json";
import { reportWarning } from "#/cli/errors/warnings";
import { endedDeployLock } from "#/cli/platform/deploy-lock";
import {
  applyPreMigrationFieldAdjustments,
  applyPreMigrationIndexAdjustments,
  buildPreMigrationChangesMap,
  buildPreMigrationIndexChangesMap,
  createPreMigrationSnapshotType,
} from "#/cli/tailordb/migrate/pre-migration-schema";
import { SKIP_ONLY_UNREPEATABLE_STEPS } from "#/cli/tailordb/migrate/remote-state";
import { formatMigrationNumber } from "#/cli/tailordb/migrate/snapshot";
import {
  handlePreconditionViolation,
  type PendingMigration,
  type PreconditionViolationSuggestions,
} from "#/cli/tailordb/migrate/types";
import { withSpan } from "#/cli/telemetry/index";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import { isDeployAbortReason } from "../signal";
import {
  executeMigrations,
  isMigrationOutcomeUnknown,
  isMigrationPartiallyApplied,
  isMigrationRunEnded,
  isRollbackSkippedWithRecord,
} from "./migration";
import {
  applyLiveIndexOrder,
  awaitAllSettledOrThrow,
  type ApplyTracking,
  createSnapshotGqlPermission,
  generateMigrationPhaseManifest,
  type GqlPermissionUndo,
  type MigrationSnapshotCache,
  namespacedTableKey,
  type MigrationPhaseSettings,
  getAffectedTableNames,
  entriesOfNamespace,
} from "./migration-execution";
import { rollbackMigration } from "./migration-rollback";
import { formatMigrationSkipSteps, MIGRATION_SKIP_STEPS_OPTION } from "./migration-skip-steps";
import type { OperatorClient } from "#/cli/platform/client";
import type {
  FieldDiffChange,
  TableScriptsModifiedChange,
} from "#/cli/tailordb/migrate/diff-calculator";
import type {
  MigrationFlow,
  MigrationAttempt,
  RestorationState,
  MigrationRunLog,
} from "./migration-flow";
import type { TailorDBChangeSet } from "./plan";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";

export async function runPreMigrationPhase(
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
  let prePhaseApplied = false;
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
    prePhaseApplied = true;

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
    // The deploy's signal stops the Pre-phase only before its first write is sent, but a resumed
    // migration's tables already hold the Pre-phase schema of an earlier deploy.
    if (!prePhaseApplied && !inProgress && isDeployAbortReason(error)) throw error;
    const shouldKeepPreMigrationSchema =
      endedDeployLock() !== undefined ||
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

export async function runPostMigrationPhase(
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
    if (endedDeployLock()) {
      runLog.partial.set(migration.namespace, migration);
      throw error;
    }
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
      if (flow.migrationContext.testAgain) throw error;
      handlePreconditionViolation(error, completedStepsSuggestions(migration));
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
    reportWarning({
      type: "preMigrationSchemaNotRestored",
      message:
        `Could not return migration ${migration.namespace}/${formatMigrationNumber(migration.number)} to its pre-migration schema: ` +
        (error instanceof Error ? error.message : String(error)),
      context: {
        namespace: migration.namespace,
        migrationNumber: migration.number,
        error: errorToJson(error).error,
      },
    });
    logger.log("The original migration error is reported below.");
  }
}

function completedStepsSuggestions(migration: PendingMigration): PreconditionViolationSuggestions {
  const steps = migration.scriptForm?.kind === "steps" ? migration.scriptForm.order : [];
  const skipSteps = assertDefined(
    formatMigrationSkipSteps(new Map([[migration.namespace, steps]])),
    `Migration ${migration.namespace}/${formatMigrationNumber(migration.number)} kept a step run without steps.`,
  );
  const suggestion = (goal: string, verb: string) =>
    "Every step completed, so the next deploy retries only the schema changes and runs the steps again only when you add, remove, or rename a step, change the order the steps run in, or the earlier run is no longer available. " +
    "Editing a completed step has no effect. " +
    `To ${goal}, rename the step that should ${verb} them and update the \`dependsOn\` lists that name it, or add a step that ${verb}s them. ` +
    `Every step then runs again from the beginning; to keep the others from running twice, pass ${skipSteps} as ${MIGRATION_SKIP_STEPS_OPTION} to that deploy, leaving out a renamed step, which cannot be skipped. ${SKIP_ONLY_UNREPEATABLE_STEPS}`;
  return {
    requiredFieldHasNullValues: suggestion("fill in the records without a value", "fill"),
    enumValueInUse: suggestion("change the records that hold a removed enum value", "change"),
  };
}

/**
 * Execute pre-migration phase for a single migration
 * @param tracking - What this apply has done so far
 * @param {OperatorClient} client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param {TailorDBChangeSet} changeSet - TailorDB change set
 * @param {PendingMigration} migration - Single pending migration
 * @param finalMigration - The last pending migration of the namespace
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @param attemptedTables - Tables whose schema this migration attempted to create or update
 * @param gqlPermissionUndo - Records how to undo each GraphQL permission this migration writes
 * @returns {Promise<void>} Promise that resolves when pre-migration phase completes
 */
async function executeSingleMigrationPrePhase(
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
  // Build pre-migration changes maps for this single migration. Includes both
  // breaking changes (required-add, unique-add, enum value removal) and the
  // warning-tier field_removed, since the Pre-phase relaxes both, plus the
  // breaking table-level index changes.
  const preMigrationChanges = buildPreMigrationChangesMap([migration]);
  const preMigrationIndexChanges = buildPreMigrationIndexChangesMap([migration]);
  const affectedTables = getAffectedTableNames(migration);
  const tableKey = (tableName: string) => namespacedTableKey(migration.namespace, tableName);
  const typeCreates = entriesOfNamespace(changeSet.type.creates, migration.namespace);
  const typeUpdates = entriesOfNamespace(changeSet.type.updates, migration.namespace);
  const { processedTables, deletedResources, migrationSnapshots } = tracking;
  const createdBeforeMigration = new Set(processedTables.created);
  const prePhaseManifest = (tableName: string) => {
    const typeChanges = preMigrationChanges.get(tableName);
    const snapshotType = buildSnapshotTypeManifest(
      migrationSnapshots,
      migration,
      tableName,
      phaseSettings,
      typeChanges,
    );
    if (!snapshotType) return undefined;
    const manifest = structuredClone(snapshotType);
    if (typeChanges && typeChanges.size > 0 && manifest.schema?.fields) {
      applyPreMigrationFieldAdjustments(manifest.schema.fields, typeChanges);
    }
    const indexChanges = preMigrationIndexChanges.get(tableName);
    if (indexChanges && indexChanges.size > 0 && manifest.schema?.indexes) {
      applyPreMigrationIndexAdjustments(manifest.schema.indexes, indexChanges);
    }
    applyLiveIndexOrder(manifest, migration.namespace, phaseSettings);
    return manifest;
  };

  for (const create of typeCreates) {
    const tableName = create.request.tailordbType?.name;
    if (
      !tableName ||
      !affectedTables.has(tableName) ||
      createdBeforeMigration.has(tableKey(tableName))
    ) {
      continue;
    }
    const tailordbType = prePhaseManifest(tableName);
    if (!tailordbType) continue;

    processedTables.created.add(tableKey(tableName));
    attemptedTables.add(tableName);
    const clonedRequest = structuredClone(create.request);
    clonedRequest.tailordbType = tailordbType;
    await client.createTailorDBType(clonedRequest);
  }

  const planlessBeforeCreates = planlessTableNames(tracking, changeSet, migration);
  for (const tableName of missingTableNames(
    tracking,
    changeSet,
    migration,
    finalMigration,
    phaseSettings,
  )) {
    const tailordbType = prePhaseManifest(tableName);
    if (!tailordbType) continue;

    processedTables.created.add(tableKey(tableName));
    deletedResources.types.delete(tableKey(tableName));
    attemptedTables.add(tableName);
    await client.createTailorDBType({
      workspaceId,
      namespaceName: migration.namespace,
      tailordbType,
    });
    await createSnapshotGqlPermission(
      tracking,
      client,
      workspaceId,
      migration.namespace,
      tableName,
      migrationSnapshots.load(migration).tables[tableName]?.permissions?.gql,
    );
  }

  for (const create of typeCreates) {
    const tableName = create.request.tailordbType?.name;
    if (
      !tableName ||
      !affectedTables.has(tableName) ||
      !createdBeforeMigration.has(tableKey(tableName))
    ) {
      continue;
    }
    const tailordbType = prePhaseManifest(tableName);
    if (!tailordbType) continue;

    attemptedTables.add(tableName);
    await client.updateTailorDBType(
      omitUndefined({
        workspaceId: create.request.workspaceId,
        namespaceName: create.request.namespaceName,
        tailordbType,
      }),
    );
  }

  for (const update of typeUpdates) {
    const tableName = update.request.tailordbType?.name;
    if (!tableName || !affectedTables.has(tableName)) continue;
    const tailordbType = prePhaseManifest(tableName);
    if (!tailordbType) continue;

    attemptedTables.add(tableName);
    const clonedRequest = structuredClone(update.request);
    clonedRequest.tailordbType = tailordbType;
    await client.updateTailorDBType(clonedRequest);
  }

  for (const tableName of planlessBeforeCreates) {
    const tailordbType = prePhaseManifest(tableName);
    if (!tailordbType) continue;

    attemptedTables.add(tableName);
    await client.updateTailorDBType({
      workspaceId,
      namespaceName: migration.namespace,
      tailordbType,
    });
    if (lacksAddedPermission(tracking, changeSet, migration, tableName)) {
      processedTables.created.add(tableKey(tableName));
      await createSnapshotGqlPermission(
        tracking,
        client,
        workspaceId,
        migration.namespace,
        tableName,
        migrationSnapshots.load(migration).tables[tableName]?.permissions?.gql,
      );
    }
  }

  const currentTableNames = new Set(Object.keys(migrationSnapshots.load(migration).tables));
  const gqlPermissionCreatesForNamespace = entriesOfNamespace(
    changeSet.gqlPermission.creates,
    migration.namespace,
  ).filter(
    (create) =>
      currentTableNames.has(create.name) &&
      !processedTables.gqlPermissionsProcessed.has(tableKey(create.name)),
  );
  const gqlPermissionUpdatesForNamespace = entriesOfNamespace(
    changeSet.gqlPermission.updates,
    migration.namespace,
  ).filter(
    (update) =>
      currentTableNames.has(update.name) &&
      !processedTables.gqlPermissionsProcessed.has(tableKey(update.name)),
  );
  if (gqlPermissionCreatesForNamespace.length + gqlPermissionUpdatesForNamespace.length > 0) {
    const gqlPermissionTypeNames = new Set(
      gqlPermissionCreatesForNamespace.map((create) => create.name),
    );
    const missingTypeCreates = typeCreates.filter((create) => {
      const tableName = create.request.tailordbType?.name;
      return (
        tableName &&
        gqlPermissionTypeNames.has(tableName) &&
        !processedTables.created.has(tableKey(tableName))
      );
    });
    for (const create of missingTypeCreates) {
      const tableName = create.request.tailordbType?.name;
      if (!tableName) continue;
      const snapshotType = buildSnapshotTypeManifest(
        migrationSnapshots,
        migration,
        tableName,
        phaseSettings,
      );
      if (!snapshotType) continue;
      processedTables.created.add(tableKey(tableName));
      attemptedTables.add(tableName);
      const clonedRequest = structuredClone(create.request);
      clonedRequest.tailordbType = snapshotType;
      await client.createTailorDBType(clonedRequest);
    }
    for (const create of gqlPermissionCreatesForNamespace) {
      gqlPermissionUndo.set(create.name, {});
    }
    for (const update of gqlPermissionUpdatesForNamespace) {
      if (update.previousPermission) {
        gqlPermissionUndo.set(update.name, { previous: update.previousPermission });
      }
    }
    await awaitAllSettledOrThrow([
      ...gqlPermissionCreatesForNamespace.map((create) =>
        client.createTailorDBGQLPermission(create.request),
      ),
      ...gqlPermissionUpdatesForNamespace.map((update) =>
        client.updateTailorDBGQLPermission(update.request),
      ),
    ]);
    for (const typeName of [
      ...gqlPermissionCreatesForNamespace.map((create) => create.name),
      ...gqlPermissionUpdatesForNamespace.map((update) => update.name),
    ]) {
      processedTables.gqlPermissionsProcessed.add(tableKey(typeName));
    }
  }
}

/**
 * Execute post-migration phase for a single migration: Apply final tables (with required: true)
 * @param tracking - What this apply has done so far
 * @param {OperatorClient} client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param {TailorDBChangeSet} changeSet - TailorDB change set
 * @param {PendingMigration} migration - Single pending migration
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @param attemptedTables - Tables whose schema this migration attempted to create or update
 * @returns {Promise<void>} Promise that resolves when post-migration phase completes
 */
async function executeSingleMigrationPostPhase(
  tracking: ApplyTracking,
  client: OperatorClient,
  workspaceId: string,
  changeSet: TailorDBChangeSet,
  migration: PendingMigration,
  phaseSettings: MigrationPhaseSettings,
  attemptedTables: Set<string>,
): Promise<void> {
  // Re-use the pre-migration changes maps to know which tables were touched in
  // this migration (so we send the post-phase final-schema update for them).
  const preMigrationChanges = buildPreMigrationChangesMap([migration]);
  const preMigrationIndexChanges = buildPreMigrationIndexChangesMap([migration]);
  const adjustedTypes = new Set([
    ...preMigrationChanges.keys(),
    ...preMigrationIndexChanges.keys(),
  ]);
  const affectedTables = getAffectedTableNames(migration);
  const snapshotManifest = (tableName: string) =>
    buildSnapshotTypeManifest(tracking.migrationSnapshots, migration, tableName, phaseSettings);

  // Tables - apply schema as of migration N (= snapshot[N]) with all breaking
  // changes enforced. The prePhase sent the same schema with breaking fields
  // relaxed; here we send it again without relaxation so required/unique/etc.
  // take effect after the data script has reconciled records.
  try {
    // For newly created tables that had pre-migration adjustments in this migration, send update with snapshot[N] values
    for (const create of entriesOfNamespace(changeSet.type.creates, migration.namespace)) {
      const tableName = create.request.tailordbType?.name;
      if (!tableName || !affectedTables.has(tableName) || !adjustedTypes.has(tableName)) {
        continue;
      }
      const snapshotType = snapshotManifest(tableName);
      if (!snapshotType) continue;
      attemptedTables.add(tableName);
      await client.updateTailorDBType(
        omitUndefined({
          workspaceId: create.request.workspaceId,
          namespaceName: create.request.namespaceName,
          tailordbType: snapshotType,
        }),
      );
    }

    // For updated tables affected by this migration, send update with snapshot[N] values
    for (const update of entriesOfNamespace(changeSet.type.updates, migration.namespace)) {
      const tableName = update.request.tailordbType?.name;
      if (!tableName || !affectedTables.has(tableName) || !adjustedTypes.has(tableName)) {
        continue;
      }
      const snapshotType = snapshotManifest(tableName);
      if (!snapshotType) continue;
      attemptedTables.add(tableName);
      await client.updateTailorDBType(
        omitUndefined({
          workspaceId: update.request.workspaceId,
          namespaceName: update.request.namespaceName,
          tailordbType: snapshotType,
        }),
      );
    }

    // Tables the plan neither creates nor updates
    for (const tableName of planlessTableNames(tracking, changeSet, migration)) {
      if (!adjustedTypes.has(tableName)) continue;
      const snapshotType = snapshotManifest(tableName);
      if (!snapshotType) continue;
      attemptedTables.add(tableName);
      await client.updateTailorDBType({
        workspaceId,
        namespaceName: migration.namespace,
        tailordbType: snapshotType,
      });
    }
  } catch (error) {
    const checkScript =
      "This error occurred during post-migration phase. Please check your migration script. ";
    handlePreconditionViolation(error, {
      requiredFieldHasNullValues:
        checkScript +
        "Ensure all existing records have values for fields being changed to required.",
      enumValueInUse:
        checkScript +
        "Ensure the script changes every record that holds an enum value the migration removes.",
    });
  }
}

/**
 * List the tables a migration changes that the workspace lacks while the last pending migration
 * omits them: the tables the migration adds and a later pending migration removes or renames away,
 * which the migration creates for its script and the migration that removes them deletes again. A
 * namespace without local definitions is left alone.
 * @param tracking - What this apply has done so far
 * @param changeSet - TailorDB change set
 * @param migration - The migration about to run
 * @param finalMigration - The last pending migration of the namespace
 * @param phaseSettings - How this deploy's migration phases write table settings
 * @returns Names of the tables
 */
function missingTableNames(
  tracking: ApplyTracking,
  changeSet: TailorDBChangeSet,
  migration: PendingMigration,
  finalMigration: PendingMigration,
  phaseSettings: MigrationPhaseSettings,
): string[] {
  if (!phaseSettings.tailorDBInputs.some((input) => input.namespace === migration.namespace)) {
    return [];
  }
  const { processedTables, deletedResources } = tracking;
  const finalTables = tracking.migrationSnapshots.load(finalMigration).tables;
  const deleted = new Set(
    entriesOfNamespace(changeSet.type.deletes, migration.namespace).map((entry) => entry.name),
  );
  return [...getAffectedTableNames(migration)].filter((tableName) => {
    const key = namespacedTableKey(migration.namespace, tableName);
    const workspaceLacks =
      !processedTables.created.has(key) &&
      (!deleted.has(tableName) || deletedResources.types.has(key));
    return workspaceLacks && !Object.hasOwn(finalTables, tableName);
  });
}

/**
 * List the tables a migration changes that the deploy plan neither creates nor updates, yet the
 * workspace holds while the migration runs: a table a later migration removes, which this deploy
 * created, from the baseline snapshot or for the migration that adds it, or which the plan
 * deletes, and a table the plan leaves unchanged because a later migration changes it back. Their
 * schema follows the history like any other table's, so the script sees the shape its migration
 * defines. An unchanged table the migration adds is left out: rolling the migration back deletes
 * the tables it adds.
 * @param tracking - What this apply has done so far
 * @param changeSet - TailorDB change set
 * @param migration - The migration about to run
 * @returns Names of the tables
 */
function planlessTableNames(
  tracking: ApplyTracking,
  changeSet: TailorDBChangeSet,
  migration: PendingMigration,
): string[] {
  const { processedTables, deletedResources } = tracking;
  const snapshotTables = tracking.migrationSnapshots.load(migration).tables;
  const planned = new Set(
    [
      ...entriesOfNamespace(changeSet.type.creates, migration.namespace),
      ...entriesOfNamespace(changeSet.type.updates, migration.namespace),
    ].map((entry) => entry.request.tailordbType?.name),
  );
  const added = tablesAddedBy(migration);
  const held = new Set([
    ...entriesOfNamespace(changeSet.type.deletes, migration.namespace).map((entry) => entry.name),
    ...entriesOfNamespace(changeSet.type.unchanged, migration.namespace)
      .map((entry) => entry.name)
      .filter((tableName) => !added.has(tableName)),
  ]);
  return [...getAffectedTableNames(migration)].filter(
    (tableName) =>
      tableName in snapshotTables &&
      !planned.has(tableName) &&
      !deletedResources.types.has(namespacedTableKey(migration.namespace, tableName)) &&
      (held.has(tableName) ||
        processedTables.created.has(namespacedTableKey(migration.namespace, tableName))),
  );
}

function tablesAddedBy(migration: PendingMigration): Set<string> {
  return new Set(
    migration.diff.changes.flatMap((change) =>
      change.kind === "table_added" || change.kind === "table_renamed" ? [change.tableName] : [],
    ),
  );
}

/**
 * Whether an earlier deploy created a table for this migration and stopped before it wrote the
 * table's GraphQL permission. The plan deletes the table, so it holds no write of the permission,
 * and a deletion of it only when the workspace has it.
 * @param tracking - What this apply has done so far
 * @param changeSet - TailorDB change set
 * @param migration - The migration about to run
 * @param tableName - Table of the migration the plan neither creates nor updates
 * @returns True when the migration has to write the permission
 */
function lacksAddedPermission(
  tracking: ApplyTracking,
  changeSet: TailorDBChangeSet,
  migration: PendingMigration,
  tableName: string,
): boolean {
  return (
    tablesAddedBy(migration).has(tableName) &&
    !tracking.processedTables.gqlPermissionsProcessed.has(
      namespacedTableKey(migration.namespace, tableName),
    ) &&
    !entriesOfNamespace(changeSet.gqlPermission.deletes, migration.namespace).some(
      (del) => del.name === tableName,
    )
  );
}

function buildSnapshotTypeManifest(
  migrationSnapshots: MigrationSnapshotCache,
  migration: PendingMigration,
  tableName: string,
  phaseSettings: MigrationPhaseSettings,
  typeChanges?: Map<string, FieldDiffChange>,
): MessageInitShape<typeof TailorDBTypeSchema> | undefined {
  const snapshot = migrationSnapshots.load(migration);
  const snapshotType = snapshot.tables[tableName];
  if (!snapshotType) return undefined;
  const typeScriptsChange = migration.diff.changes.find(
    (change): change is TableScriptsModifiedChange =>
      change.kind === "table_scripts_modified" && change.tableName === tableName,
  );
  const manifestSnapshotType = typeChanges
    ? createPreMigrationSnapshotType(snapshotType, typeChanges, typeScriptsChange)
    : snapshotType;
  return generateMigrationPhaseManifest(manifestSnapshotType, migration.namespace, phaseSettings);
}
