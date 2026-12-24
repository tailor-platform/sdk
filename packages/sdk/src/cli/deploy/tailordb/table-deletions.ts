import { errorToJson } from "#/cli/errors/error-json";
import { toError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { clearMigrationCleanupRecord } from "./migration";
import {
  awaitAllSettledOrThrow,
  type ApplyTracking,
  type DeletedResources,
  namespacedTableKey,
  entriesOfNamespace,
} from "./migration-execution";
import { type PreviousFunctions, sendTableChange } from "./migration-flow";
import { isRecreated, type TailorDBChangeSet } from "./plan";
import type { OperatorClient } from "#/cli/platform/client";

/**
 * Delete the tables that have a planned deletion, each with its GraphQL permission first, and record them in `deletedResources`.
 * @param tracking - What this apply has done so far
 * @param client - Operator client instance
 * @param changeSet - TailorDB change set
 * @param namespace - Namespace of the tables
 * @param tableNames - Tables to delete; those without a planned deletion are skipped
 * @param permissionsDeletedByDeploy - Permissions the deploy's own cleanup already deleted
 * @returns The tables this call deleted
 */
export async function deletePlannedTables(
  tracking: Pick<ApplyTracking, "deletedResources" | "gqlPermissions">,
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
  namespace: string,
  tableNames: ReadonlySet<string>,
  permissionsDeletedByDeploy: ReadonlySet<string> = new Set(),
): Promise<ReadonlySet<string>> {
  const { deletedResources, gqlPermissions } = tracking;
  const tableKey = (tableName: string) => namespacedTableKey(namespace, tableName);
  const isKept = (name: string) => isRecreated(changeSet, namespace, name);
  // The closing deletions skip a planned permission deletion the deploy's own cleanup already
  // made, unless the plan creates the table again and a later removal must delete it once more.
  for (const del of entriesOfNamespace(changeSet.gqlPermission.deletes, namespace)) {
    if (permissionsDeletedByDeploy.has(del.name) && !isKept(del.name)) {
      deletedResources.gqlPermissions.add(tableKey(del.name));
    }
  }
  const gqlPermissionsToDelete = entriesOfNamespace(
    changeSet.gqlPermission.deletes,
    namespace,
  ).filter(
    (del) =>
      tableNames.has(del.name) &&
      !permissionsDeletedByDeploy.has(del.name) &&
      gqlPermissions.has(tableKey(del.name)) &&
      !deletedResources.gqlPermissions.has(tableKey(del.name)),
  );
  for (const del of gqlPermissionsToDelete) {
    await client.deleteTailorDBGQLPermission(del.request);
    gqlPermissions.delete(tableKey(del.name));
    deletedResources.gqlPermissions.add(tableKey(del.name));
  }

  const typesToDelete = entriesOfNamespace(changeSet.type.deletes, namespace).filter(
    (del) => tableNames.has(del.name) && !deletedResources.types.has(tableKey(del.name)),
  );
  for (const del of typesToDelete) {
    await client.deleteTailorDBType(del.request);
    deletedResources.types.add(tableKey(del.name));
  }

  for (const tableName of new Set([
    ...gqlPermissionsToDelete.map((del) => del.name),
    ...typesToDelete.map((del) => del.name),
  ])) {
    // A table the plan also creates is deleted again at each later removal.
    if (!isKept(tableName)) continue;
    deletedResources.types.delete(tableKey(tableName));
    deletedResources.gqlPermissions.delete(tableKey(tableName));
  }
  return new Set(typesToDelete.map((del) => del.name));
}

/**
 * Delete the tables a migration removes, once its checkpoint is committed: first the GraphQL
 * permissions the deploy created for them, then the planned deletions, then the tables the deploy
 * created that the plan holds no deletion for (the workspace lacked them and the final schema
 * omits them). Each table the deploy created is forgotten as created, with its permission, so a
 * later migration that adds the same name creates both again.
 * @param tracking - What this apply has done so far
 * @param client - Operator client instance
 * @param changeSet - TailorDB change set
 * @param workspaceId - Workspace ID
 * @param namespace - Namespace of the tables
 * @param tableNames - Tables the migration removes
 */
export async function deleteRemovedTables(
  tracking: ApplyTracking,
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
  workspaceId: string,
  namespace: string,
  tableNames: ReadonlySet<string>,
): Promise<void> {
  const { processedTables, deletedResources, gqlPermissions } = tracking;
  const tableKey = (tableName: string) => namespacedTableKey(namespace, tableName);
  const createdByDeploy = [...tableNames].filter((tableName) =>
    processedTables.created.has(tableKey(tableName)),
  );

  const plannedPermissions = new Set(
    entriesOfNamespace(changeSet.gqlPermission.deletes, namespace).map((del) => del.name),
  );
  const permissionsDeleted = new Set<string>();
  for (const tableName of tableNames) {
    if (!processedTables.gqlPermissionsProcessed.has(tableKey(tableName))) continue;
    // The plan deletes the permission of a table the workspace already had, unless it had none.
    if (!createdByDeploy.includes(tableName) && plannedPermissions.has(tableName)) continue;
    if (!deletedResources.gqlPermissions.has(tableKey(tableName))) {
      await client.deleteTailorDBGQLPermission({
        workspaceId,
        namespaceName: namespace,
        typeName: tableName,
      });
      permissionsDeleted.add(tableName);
    }
    gqlPermissions.delete(tableKey(tableName));
    processedTables.gqlPermissionsProcessed.delete(tableKey(tableName));
  }

  const typesDeleted = await deletePlannedTables(
    tracking,
    client,
    changeSet,
    namespace,
    tableNames,
    permissionsDeleted,
  );

  for (const tableName of createdByDeploy) {
    if (!typesDeleted.has(tableName) && !deletedResources.types.has(tableKey(tableName))) {
      await client.deleteTailorDBType({
        workspaceId,
        namespaceName: namespace,
        tailordbTypeName: tableName,
      });
    }
    processedTables.created.delete(tableKey(tableName));
  }
}

interface NamespacedDeletion {
  name: string;
  request: { namespaceName?: string | undefined };
}

function isDeleted(deleted: ReadonlySet<string>, del: NamespacedDeletion): boolean {
  return deleted.has(`${del.request.namespaceName}/${del.name}`);
}

export type TableDeletion = TailorDBChangeSet["type"]["deletes"][number];

/**
 * Delete the planned GraphQL permissions and tables that no migration has deleted.
 * @param client - Operator client instance
 * @param changeSet - TailorDB change set
 * @param deletedResources - What this apply has deleted so far
 * @param previousFunctions - Hears of the deletions
 * @param onTableDeleted - Called once each table is deleted
 */
export async function applyRemainingDeletions(
  client: OperatorClient,
  changeSet: TailorDBChangeSet,
  deletedResources: DeletedResources,
  previousFunctions: PreviousFunctions | undefined,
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
        await sendTableChange(previousFunctions, del.request.namespaceName, () =>
          client.deleteTailorDBType(del.request),
        );
        onTableDeleted(del);
      }),
  );
}

export async function clearCleanupRecord(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
): Promise<void> {
  try {
    await clearMigrationCleanupRecord(client, workspaceId, namespaceName);
  } catch (error) {
    reportWarning({
      type: "migrationRecordNotRemoved",
      message: `The tables of namespace '${namespaceName}' that were pending deletion have been deleted, but the record of the pending deletion could not be removed: ${toError(error).message}`,
      suggestion: "A later deploy removes it.",
      context: {
        namespace: namespaceName,
        record: "pendingDeletion",
        error: errorToJson(error).error,
      },
    });
  }
}
