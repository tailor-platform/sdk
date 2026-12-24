import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { toError } from "#/cli/errors/errors";
import { formatMigrationGenerateHint } from "#/cli/tailordb/migrate/hints";
import { formatMigrationNumber, type TailorDBSnapshotType } from "#/cli/tailordb/migrate/snapshot";
import {
  generateTailorDBTypeManifestFromSnapshot,
  protoGqlPermission,
} from "#/cli/tailordb/migrate/snapshot-manifest";
import { adoptRecordedScripts } from "#/cli/tailordb/migrate/snapshot-script-compatibility";
import {
  isEnumValueInUseError,
  isRequiredFieldNullValuesError,
} from "#/cli/tailordb/migrate/types";
import { assertDefined } from "#/utils/assert";
import { isRequestUnchanged } from "../compare";
import { reportDeployProgress } from "../progress";
import { isSameGqlPermission, tailordbTypeComparison } from "./compare";
import {
  awaitAllSettledOrThrow,
  generateMigrationPhaseManifest,
  type GqlPermission,
  namespacedTableKey,
  resolveMigrationSnapshotSettings,
  writeGqlPermission,
} from "./migration-execution";
import type { MigrationFlow, RestorationState, MigrationFailure } from "./migration-flow";
import type { TailorDBChangeSet } from "./plan";

interface LocalDefinitionWrites {
  /** Planned creates that the migrations did not perform, by namespace. */
  creates: Map<string, TailorDBChangeSet["type"]["creates"]>;
  /** Local definitions that differ from the last pending migration, by namespace and table name. */
  updates: Map<string, Record<string, TailorDBSnapshotType>>;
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
    const localTypes = Object.entries(input.types).map(
      ([tableName, type]): [string, TailorDBSnapshotType] => {
        const settledType = settledTables[tableName];
        return [tableName, settledType ? adoptRecordedScripts(type, settledType) : type];
      },
    );
    const differing = localTypes.filter(([tableName, localType]) => {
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
    isRequiredFieldNullValuesError(error) ||
    isEnumValueInUseError(error)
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
export async function applyLocalDefinitions(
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
    reportDeployProgress({
      type: "localDefinitionsApplied",
      namespace: namespaceName,
      migrationNumber: lastMigration.number,
      tableNames,
    });
  }
  return undefined;
}

interface LocalGqlPermission {
  namespace: string;
  tableName: string;
  permission: GqlPermission | undefined;
}

/**
 * Give the tables of the migrating namespaces the GraphQL permissions of the local definitions,
 * or none, where the migrations left another: one outside the last snapshot, or one that differs
 * from it with `--no-schema-check`. Runs before maintenance mode ends, so that no request is served
 * under a permission the local definitions do not give.
 * @param flow - Migration flow
 * @param deferredKeys - `<namespace>/<table>` of the permissions no migration writes
 * @returns The failure of a write
 */
export async function applyDeferredGqlPermissions(
  flow: MigrationFlow,
  deferredKeys: ReadonlySet<string>,
): Promise<MigrationFailure | undefined> {
  const { client, changeSet, tracking, migrationContext } = flow;
  const local = new Map<string, LocalGqlPermission>();
  // The plan names a permission it leaves unchanged without its value, and a migration may have
  // changed it since.
  for (const { namespace, types } of migrationContext.tailorDBInputs) {
    for (const [tableName, { permissions }] of Object.entries(types)) {
      const permission = permissions?.gql && protoGqlPermission(permissions.gql);
      local.set(namespacedTableKey(namespace, tableName), { namespace, tableName, permission });
    }
  }
  for (const { name, request } of [
    ...changeSet.gqlPermission.creates,
    ...changeSet.gqlPermission.updates,
  ]) {
    const { namespaceName: namespace, permission } = request;
    if (!namespace || !permission) continue;
    local.set(namespacedTableKey(namespace, name), { namespace, tableName: name, permission });
  }
  for (const key of tracking.gqlPermissions.keys()) {
    const [namespace = "", tableName = ""] = key.split("/");
    if (!local.has(key)) local.set(key, { namespace, tableName, permission: undefined });
  }
  const writes = [...local].filter(
    ([key, { namespace, permission }]) =>
      flow.migratingNamespaces.has(namespace) &&
      (deferredKeys.has(key) || !isSameGqlPermission(tracking.gqlPermissions.get(key), permission)),
  );
  if (writes.length === 0) return undefined;

  flow.timeline?.enter("postMigration");
  try {
    await awaitAllSettledOrThrow(
      writes.map(([, { namespace, tableName, permission }]) =>
        writeGqlPermission(
          tracking,
          client,
          migrationContext.workspaceId,
          namespace,
          tableName,
          permission,
        ),
      ),
    );
    return undefined;
  } catch (error) {
    return { error };
  } finally {
    flow.timeline?.enter("restore");
  }
}
