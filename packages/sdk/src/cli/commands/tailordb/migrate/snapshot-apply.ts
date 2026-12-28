import { Code, ConnectError } from "@connectrpc/connect";
import { partition } from "es-toolkit/array";
import {
  protectedResourceConflictError,
  protectedResourceParentError,
} from "#/cli/deploy/protected-resources";
import {
  fetchProtectedResources,
  type KeptResource,
  sdkKeepLabelKey,
  tailorDBGqlPermissionPath,
  tailorDBTablePath,
} from "#/cli/deploy/protection-label";
import { CLIError, internalError } from "#/cli/errors/errors";
import { fetchAll, fetchAllTolerant, type OperatorClient } from "#/cli/platform/client";
import {
  compareSnapshotWithRemote,
  generateAllTypeManifestsFromSnapshot,
  protoGqlPermission,
  type GenerateAllManifestsOptions,
} from "#/cli/tailordb/migrate/snapshot-manifest";
import { applyDeployedIndexOrder } from "#/cli/tailordb/migrate/snapshot-order";
import { isMigrationRestricted } from "#/cli/tailordb/migrate/snapshot-remote";
import type { SchemaSnapshot } from "#/cli/tailordb/migrate/snapshot-types";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  TailorDBType as ProtoTailorDBType,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";

type RemoteGqlPermission = Awaited<
  ReturnType<OperatorClient["listTailorDBGQLPermissions"]>
>["permissions"][number];

type DesiredGqlPermission = {
  typeName: string;
  permission: ReturnType<typeof protoGqlPermission>;
};

type TableManifest = MessageInitShape<typeof TailorDBTypeSchema>;

type SnapshotApplyTarget = {
  client: OperatorClient;
  workspaceId: string;
  namespace: string;
};

export type SnapshotApplyPlan = {
  creates: string[];
  updates: string[];
  deletes: string[];
  desiredGqlPermissions: DesiredGqlPermission[];
  gqlPermissionDeletes: RemoteGqlPermission[];
  remoteGqlPermissionTypes: ReadonlySet<string>;
  remoteTypes: ReadonlyMap<string, ProtoTailorDBType>;
  /** Protected tables and GraphQL permissions the snapshot does not define, left in place. */
  kept: KeptResource[];
};

export type PlanSnapshotApplyParams = SnapshotApplyTarget & {
  snapshot: SchemaSnapshot;
};

export type ApplySnapshotPlanParams = SnapshotApplyTarget & {
  snapshot: SchemaSnapshot;
  manifestOptions: GenerateAllManifestsOptions;
  plan: SnapshotApplyPlan;
  /** Whether an index keeps the field order it has in the workspace. */
  keepsRemoteIndexOrder: boolean;
};

async function fetchRemoteGqlPermissions(
  target: SnapshotApplyTarget,
): Promise<RemoteGqlPermission[]> {
  const { client, workspaceId, namespace } = target;
  return fetchAllTolerant(async (pageToken, maxPageSize) => {
    const { permissions, nextPageToken } = await client.listTailorDBGQLPermissions({
      workspaceId,
      namespaceName: namespace,
      pageToken,
      pageSize: maxPageSize,
    });
    return [permissions, nextPageToken];
  });
}

async function fetchRemoteTypes(target: SnapshotApplyTarget): Promise<ProtoTailorDBType[]> {
  const { client, workspaceId, namespace } = target;
  return fetchAll(async (pageToken, maxPageSize) => {
    try {
      const { tailordbTypes, nextPageToken } = await client.listTailorDBTypes({
        workspaceId,
        namespaceName: namespace,
        pageToken,
        pageSize: maxPageSize,
      });
      return [tailordbTypes, nextPageToken];
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "MIGRATION_NAMESPACE_NOT_DEPLOYED",
          message: `Cannot apply the snapshot: TailorDB namespace "${namespace}" has not been deployed yet.`,
          suggestion: "Deploy the namespace first.",
          cause: error,
        });
      }
      throw error;
    }
  });
}

/**
 * Work out what it takes to make the remote namespace match a snapshot.
 *
 * GQL permissions are reconciled alongside tables: upsert the ones defined
 * in the snapshot, delete remote ones with no snapshot counterpart
 * (including those of deleted tables — an orphaned permission can block
 * the table deletion). Protected ones without a counterpart stay in place, and
 * the plan fails when the snapshot defines a protected one or the namespace itself is protected.
 * @param params - Remote namespace and the snapshot to reach
 * @param params.client - Operator client instance
 * @param params.workspaceId - Workspace ID
 * @param params.namespace - TailorDB namespace
 * @param params.snapshot - Snapshot the remote should match
 * @returns Tables and GQL permissions to create, update, and delete
 */
export async function planSnapshotApply(
  params: PlanSnapshotApplyParams,
): Promise<SnapshotApplyPlan> {
  const { snapshot, ...target } = params;
  const remoteTypes = await fetchRemoteTypes(target);
  const existingTypeNames = new Set(remoteTypes.map((t) => t.name));
  const { creates, updates, deletes } = compareSnapshotWithRemote(snapshot, existingTypeNames);

  const remoteGqlPermissions = await fetchRemoteGqlPermissions(target);
  const remoteGqlPermissionTypes = new Set(remoteGqlPermissions.map((p) => p.typeName));
  const desiredGqlPermissions = Object.entries(snapshot.tables).flatMap(
    ([typeName, snapshotType]) =>
      snapshotType.permissions?.gql
        ? [{ typeName, permission: protoGqlPermission(snapshotType.permissions.gql) }]
        : [],
  );
  const desiredGqlPermissionTypes = new Set(desiredGqlPermissions.map((p) => p.typeName));
  const gqlPermissionDeletes = remoteGqlPermissions.filter(
    (p) => !desiredGqlPermissionTypes.has(p.typeName),
  );

  const protection = await fetchProtectedResources(target.client, target.workspaceId);
  const { namespace } = target;
  const isTableProtected = (name: string) => protection.has(tailorDBTablePath(namespace, name));
  const isPermissionProtected = (name: string) =>
    protection.has(tailorDBGqlPermissionPath(namespace, name));
  const isNamespaceProtected = protection.has(`tailordb:${namespace}`);
  const conflicts: KeptResource[] = [
    ...(isNamespaceProtected
      ? [{ resourceType: "tailordb.service" as const, name: namespace }]
      : []),
    ...updates
      .filter(isTableProtected)
      .map((name) => ({ resourceType: "tailordb.type" as const, name, namespace })),
    ...desiredGqlPermissions
      .filter((p) => remoteGqlPermissionTypes.has(p.typeName) && isPermissionProtected(p.typeName))
      .map((p) => ({
        resourceType: "tailordb.gql_permission" as const,
        name: p.typeName,
        namespace,
      })),
  ];
  if (conflicts.length > 0) {
    throw protectedResourceConflictError(
      conflicts,
      isNamespaceProtected
        ? `The label of the namespace also protects its tables, so first put the label on each table to keep that the migration does not have: the command deletes the ones without it. Then remove the "${sdkKeepLabelKey}" label of the namespace, leaving its other labels, and run the command again. Before the next deploy, also label each table that another tool manages and the migration has.`
        : `Remove the "${sdkKeepLabelKey}" label and run the command again, which writes the schema of the migration to the resource. If another tool manages the resource, add the label again before the next deploy: without it, that deploy can delete the resource.`,
    );
  }
  const [keptTables, tableDeletes] = partition(deletes, (name) =>
    protection.covers(tailorDBTablePath(namespace, name)),
  );
  const [keptPermissions, permissionDeletes] = partition(gqlPermissionDeletes, (p) =>
    protection.covers(tailorDBGqlPermissionPath(namespace, p.typeName)),
  );
  const parents = tableDeletes.flatMap((name) => {
    const contains = protection.within(tailorDBTablePath(namespace, name));
    return contains.length > 0
      ? [{ resourceType: "tailordb.type" as const, name, namespace, contains }]
      : [];
  });
  if (parents.length > 0) throw protectedResourceParentError(parents);

  return {
    creates,
    updates,
    deletes: tableDeletes,
    desiredGqlPermissions,
    gqlPermissionDeletes: permissionDeletes,
    kept: [
      ...keptTables.map((name) => ({ resourceType: "tailordb.type" as const, name, namespace })),
      ...keptPermissions.map((p) => ({
        resourceType: "tailordb.gql_permission" as const,
        name: p.typeName,
        namespace,
      })),
    ],
    remoteGqlPermissionTypes,
    remoteTypes: new Map(remoteTypes.map((type) => [type.name, type])),
  };
}

/**
 * Make the required fields a remote table lacks optional in its manifest. The Platform looks for
 * records without a value only when a field the table already has becomes required, so such a field
 * has to exist as optional before the manifest itself is sent. Members of an object field stay as
 * they are: for them that check also refuses records without the object.
 * @param manifest - Manifest of the table
 * @param remoteType - The table as the remote has it
 * @returns The manifest to send first, or `undefined` when the table lacks no required field
 */
function withMissingRequiredFieldsOptional(
  manifest: TableManifest,
  remoteType: ProtoTailorDBType | undefined,
): TableManifest | undefined {
  const remoteFields = new Set(Object.keys(remoteType?.schema?.fields ?? {}));
  const relaxed = structuredClone(manifest);
  const missing = Object.entries(relaxed.schema?.fields ?? {}).filter(
    ([name, field]) => field.required && !remoteFields.has(name),
  );
  if (missing.length === 0) return undefined;
  for (const [, field] of missing) field.required = false;
  return relaxed;
}

/**
 * Send a plan to the remote: create and update tables, update again those that
 * lacked a required field, upsert and delete GQL permissions, delete tables,
 * then take the tables out of maintenance mode. The writes within each step run
 * concurrently, so a failure partway leaves the remote partly updated, with
 * the tables still in maintenance mode if any step before the last one failed;
 * running the same plan again converges it.
 * @param params - Remote namespace, snapshot, and the plan to send
 * @param params.client - Operator client instance
 * @param params.workspaceId - Workspace ID
 * @param params.namespace - TailorDB namespace
 * @param params.snapshot - Snapshot the manifests are generated from
 * @param params.manifestOptions - Manifest generation options deploy would use
 * @param params.plan - What {@link planSnapshotApply} returned
 * @param params.keepsRemoteIndexOrder - Whether the remote indexes keep their field order
 */
export async function applySnapshotPlan(params: ApplySnapshotPlanParams): Promise<void> {
  const { client, workspaceId, namespace, snapshot, manifestOptions, plan, keepsRemoteIndexOrder } =
    params;
  const { creates, updates, deletes, desiredGqlPermissions, gqlPermissionDeletes } = plan;
  const manifests = generateAllTypeManifestsFromSnapshot(snapshot, manifestOptions);
  const restrictedManifests = generateAllTypeManifestsFromSnapshot(snapshot, {
    ...manifestOptions,
    suppressRecordEvents: true,
    suppressGqlMutations: true,
  });

  // Resolve all manifests before issuing any RPC: a missing manifest
  // indicates an internal inconsistency, and skipping or failing midway
  // would leave the remote schema partially synced.
  const manifestFor = (tableName: string, from: typeof manifests) => {
    const manifest = from.get(tableName);
    if (!manifest) {
      throw internalError(
        `Internal error: no manifest generated for table "${tableName}". No changes were applied.`,
      );
    }
    if (keepsRemoteIndexOrder) applyDeployedIndexOrder(manifest, plan.remoteTypes.get(tableName));
    return manifest;
  };
  const isRestricted = (tableName: string) =>
    isMigrationRestricted(plan.remoteTypes.get(tableName)?.schema?.settings);
  const createManifests = creates.map((tableName) => manifestFor(tableName, manifests));
  const updateManifests = updates.map((tableName) => {
    const manifest = manifestFor(
      tableName,
      isRestricted(tableName) ? restrictedManifests : manifests,
    );
    return {
      manifest,
      sentFirst: withMissingRequiredFieldsOptional(manifest, plan.remoteTypes.get(tableName)),
    };
  });
  const releaseManifests = updates
    .filter((tableName) => isRestricted(tableName))
    .map((tableName) => manifestFor(tableName, manifests))
    .filter((manifest) => !isMigrationRestricted(manifest.schema?.settings));
  const updateTable = (tailordbType: TableManifest) =>
    client.updateTailorDBType({ workspaceId, namespaceName: namespace, tailordbType });

  await Promise.all([
    ...createManifests.map((tailordbType) =>
      client.createTailorDBType({
        workspaceId,
        namespaceName: namespace,
        tailordbType,
      }),
    ),
    ...updateManifests.map(({ manifest, sentFirst }) => updateTable(sentFirst ?? manifest)),
  ]);
  await Promise.all(
    updateManifests.flatMap(({ manifest, sentFirst }) =>
      sentFirst ? [updateTable(manifest)] : [],
    ),
  );
  await Promise.all(
    desiredGqlPermissions.map(({ typeName, permission }) => {
      const request = { workspaceId, namespaceName: namespace, typeName, permission };
      return plan.remoteGqlPermissionTypes.has(typeName)
        ? client.updateTailorDBGQLPermission(request)
        : client.createTailorDBGQLPermission(request);
    }),
  );
  await Promise.all(
    gqlPermissionDeletes.map((p) =>
      client.deleteTailorDBGQLPermission({
        workspaceId,
        namespaceName: namespace,
        typeName: p.typeName,
      }),
    ),
  );
  await Promise.all(
    deletes.map((tableName) =>
      client.deleteTailorDBType({
        workspaceId,
        namespaceName: namespace,
        tailordbTypeName: tableName,
      }),
    ),
  );
  await Promise.all(releaseManifests.map((manifest) => updateTable(manifest)));
}
