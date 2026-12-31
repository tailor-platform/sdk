import { CLIError } from "#/cli/errors/errors";
import { fetchAllTolerant } from "#/cli/platform/client";
import { formatMigrationGenerateHint } from "#/cli/tailordb/migrate/hints";
import {
  diffForResume,
  getTablesDeletedAfterCheckpoint,
} from "#/cli/tailordb/migrate/pre-migration-schema";
import { buildInProgressSnapshot } from "#/cli/tailordb/migrate/schema-checks";
import {
  reconstructSnapshotFromMigrations,
  formatMigrationNumber,
  type SchemaSnapshot,
} from "#/cli/tailordb/migrate/snapshot";
import {
  handlePreconditionViolation,
  type PendingMigration,
  type PreconditionViolationSuggestions,
} from "#/cli/tailordb/migrate/types";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  createSnapshotGqlPermission,
  generateMigrationPhaseManifest,
  type MigrationSnapshotCache,
  namespacedTableKey,
  releaseRecordedMaintenanceMode,
  resolveMigrationSnapshotSettings,
  type MigrationRestrictionState,
} from "./migration-execution";
import {
  tablesCreatedFromCheckpoint,
  type PendingMigrationIndex,
  type MigrationFlow,
  updateTable,
} from "./migration-flow";
import { isRecreated, plansTable, type TailorDBPlanResult } from "./plan";
import type { ValidateAndDetectResult } from "./migration-validation";

export function preconditionViolationSuggestions(
  context: TailorDBPlanResult["context"],
): PreconditionViolationSuggestions {
  const generateCommand = formatMigrationGenerateHint(context.config.path);
  const next = context.testAgain ? "" : ", then deploy again";
  return {
    requiredFieldHasNullValues:
      `Fill in those records first, for example with \`tailor query\`${next}. ` +
      `For a namespace with \`migration\` configured, run ${generateCommand} instead to fill them in with a migration script during the deploy.`,
    enumValueInUse:
      `Change those records to a value the field keeps first, for example with \`tailor query\`${next}. ` +
      `For a namespace with \`migration\` configured, run ${generateCommand} instead to change them with a migration script during the deploy.`,
  };
}

export function indexPendingMigrations(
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
export function loadPreMigrationSnapshots(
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
 * Give each migration recorded as in progress, or without a script and left by an interrupted
 * deploy, the diff to resume it from
 * @param validation - Validation result of this deploy
 * @param restrictionState - Captured tables
 * @returns Validation result with those diffs
 */
export function withDiffsForResume(
  validation: ValidateAndDetectResult,
  restrictionState: MigrationRestrictionState,
): ValidateAndDetectResult {
  const pendingMigrations = validation.pendingMigrations.map((migration) => {
    const { namespace, number, diff, hasScript } = migration;
    const resumes =
      validation.inProgressMigrations[namespace]?.number === number ||
      (!hasScript && validation.interruptedMigrations[namespace] === number);
    if (!resumes) return migration;
    const tables = assertDefined(
      restrictionState.get(namespace),
      "every migrating namespace's tables are captured",
    );
    const remoteTypes = [...tables.values()].flatMap(({ tailordbType }) => tailordbType ?? []);
    return { ...migration, diff: diffForResume(diff, remoteTypes) };
  });
  return { ...validation, pendingMigrations };
}

/**
 * The schema in place in each migrating namespace when the deploy starts: the Pre-phase schema of
 * a migration recorded as in progress, or else the checkpoint's.
 * @param flow - Migration flow
 * @returns Schema by namespace
 */
export function schemasAtDeployStart(flow: MigrationFlow): Map<string, SchemaSnapshot> {
  return new Map(
    [...flow.preMigrationSnapshots].map(([namespace, snapshot]) => {
      const first = flow.pending.firstByNamespace.get(namespace);
      const resumed =
        first && flow.validation.inProgressMigrations[namespace]?.number === first.number;
      return [namespace, resumed ? buildInProgressSnapshot(snapshot, first.diff) : snapshot];
    }),
  );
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
export function releaseRecordedMaintenanceModes(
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
export async function applyChangesBeforeMigrations(flow: MigrationFlow): Promise<Set<string>> {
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
      const tailordbType = generateMigrationPhaseManifest(priorTable, namespaceName, phaseSettings);
      await client.createTailorDBType(
        omitUndefined({
          workspaceId: create.request.workspaceId,
          namespaceName,
          tailordbType,
        }),
      );
      phaseSettings.liveTables?.set(tableKey, tailordbType);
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
      await updateTable(client, update, flow.previousFunctions);
    }
  } catch (error) {
    handlePreconditionViolation(error, preconditionViolationSuggestions(migrationContext));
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
 * List what each migrating namespace's tables return to before any migration commits: the
 * settings captured before maintenance mode, and the checkpoint's settings for the tables this
 * deploy created from it.
 * @param flow - Migration flow, once the changes before the migrations are applied
 * @returns Settings to restore, by namespace and table name
 */
export function settingsAtCheckpoint(flow: MigrationFlow): MigrationRestrictionState {
  const { tailorDBInputs, executorUsedTables } = flow.migrationContext;
  const settings = new Map(flow.settingsBeforeMaintenanceMode);
  for (const [namespaceName, snapshot] of flow.preMigrationSnapshots) {
    const input = tailorDBInputs.find((entry) => entry.namespace === namespaceName);
    const created = tablesCreatedFromCheckpoint(flow, namespaceName);
    if (!input || created.size === 0) continue;
    const checkpointSettings = resolveMigrationSnapshotSettings(
      snapshot,
      input,
      executorUsedTables,
    );
    settings.set(
      namespaceName,
      new Map([
        ...(settings.get(namespaceName) ?? []),
        ...[...checkpointSettings].filter(([tableName]) => created.has(tableName)),
      ]),
    );
  }
  return settings;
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
