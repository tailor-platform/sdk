import { logger } from "#/cli/ui/logger";
import { bigQueryDatasetKey } from "#/parser/service/tailordb-replication/index";
import { deploymentPlanResults, type PlannedDeployment, type PlanResults } from "./apply-phases";
import { createChangeSet, type HasName } from "./change-set";
import { assertNoDuplicateResourceNames } from "./duplicate-resource-names";
import { idpClientVaultName } from "./idp";
import { MANAGED_RESOURCE_LABELS, type ManagedResourceType } from "./managed-resource-type";
import { tailorDBGqlPermissionPath, tailorDBTablePath } from "./protection-label";
import type {
  ImportantResourceDeletion,
  OwnerConflict,
  UnmanagedResource,
  WorkspaceTakeover,
} from "./confirm";
import type { BuiltDeploymentTarget } from "./deployment-target";
import type { DeployOwner, ResourceKind, UnchangedAnnotation } from "./label";
import type { OwnershipResult } from "./owned-resource";

/**
 * Decide which renamed-away applications should be deleted. Excludes the
 * deploy targets themselves: id regeneration alone keeps the name unchanged,
 * so deleting by name would destroy a live app.
 * @param params - Inputs for the computation
 * @param params.conflicts - Detected owner conflicts across all services
 * @param params.resourceOwners - App names that still own resources we don't manage
 * @param params.protectedAppNames - App names that must not be deleted
 * @returns Names of empty old applications that should be deleted
 */
export function computeRenamedAppDeletions(params: {
  conflicts: ReadonlyArray<Pick<OwnerConflict, "currentOwner">>;
  resourceOwners: ReadonlySet<string>;
  protectedAppNames: ReadonlySet<string>;
}): string[] {
  const { conflicts, resourceOwners, protectedAppNames } = params;
  const conflictOwners = new Set(conflicts.map((c) => c.currentOwner));
  return [...conflictOwners].filter(
    (owner) => !resourceOwners.has(owner) && !protectedAppNames.has(owner),
  );
}
/**
 * Reject resource names that collide across configs. Each checked resource
 * type is workspace-global (its TRN is not qualified by namespace or app), so
 * a duplicate name would make two configs target the same platform resource:
 * one config's apply could overwrite the other's, or a fresh create could be
 * attempted twice. Resolver and auth-hook function names are namespace- or
 * app-qualified and are intentionally excluded.
 * @param targets - Built deployment targets to check
 */
export function assertUniqueGlobalResourceNames(
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): void {
  assertNoDuplicateResourceNames(targets, [
    ...MANAGED_RESOURCE_TYPES.flatMap((resourceType) => {
      const { globalNames }: ManagedResource = MANAGED_RESOURCES[resourceType];
      return globalNames
        ? [
            {
              resourceType,
              resourceLabel: MANAGED_RESOURCE_LABELS[resourceType],
              namesOf: globalNames,
            },
          ]
        : [];
    }),
    {
      resourceType: "tailordb.replication_destination",
      resourceLabel: "BigQuery dataset of TailorDB replication destinations",
      namesOf: (target) =>
        target.application.dbReplicationDestinations.map(({ bigquery }) =>
          bigQueryDatasetKey(bigquery),
        ),
    },
  ]);
}

/**
 * Every `PlanResults` entry carries ownership-tracking fields; deriving the
 * list from `results` itself (instead of naming each key) keeps these
 * collectors in sync with `PlannedDeployment` as resource types are added.
 * @param results - Plan results for a single deployment
 * @returns The ownership-tracking plan entries
 */
function ownershipTrackedPlans(results: PlanResults): ReadonlyArray<OwnershipResult> {
  return Object.values(results);
}

export function collectOwnerConflicts(results: PlanResults): OwnerConflict[] {
  return ownershipTrackedPlans(results).flatMap((plan) => plan.conflicts);
}

export function collectUnmanagedResources(results: PlanResults): UnmanagedResource[] {
  return ownershipTrackedPlans(results).flatMap((plan) => plan.unmanaged);
}

export function collectTakeovers(results: PlanResults): WorkspaceTakeover[] {
  return ownershipTrackedPlans(results).flatMap((plan) => plan.takeovers);
}

function collectResourceOwners(results: PlanResults): Set<string> {
  return new Set(ownershipTrackedPlans(results).flatMap((plan) => [...plan.resourceOwners]));
}

type WorkflowJobFunctionItem = { jobFunctionName: string };
export type ManagedResourceItem = HasName | WorkflowJobFunctionItem;

type ManagedResourceChangeSet<Item = ManagedResourceItem> = {
  creates: Item[];
  updates: Item[];
  deletes: Array<Item & Pick<ImportantResourceDeletion, "openExecutions">>;
  replaces: Item[];
  unchanged: Array<Item & UnchangedAnnotation>;
  lines: () => string[];
};

/** Items of a change set, each of which carries the fields its namespace is read from. */
type PlannedItem<C extends ManagedResourceChangeSet<HasName>> =
  | C["creates"][number]
  | C["updates"][number]
  | C["deletes"][number]
  | C["replaces"][number]
  | C["unchanged"][number];

type TrnPath = `${ResourceKind}:${string}`;

/** The decisions each resource type's entry in `MANAGED_RESOURCES` states. */
type ManagedResourcePolicy = {
  /**
   * The part of an item's TRN after the workspace ID, from its name and its namespace, by which a
   * protected resource is found; `false` when the Platform gives the type no TRN.
   */
  trnPath: ((name: string, namespace: string) => TrnPath) | false;
  /** The TRN paths of other resources that deleting an item deletes. */
  deletesWith?: ((name: string, namespace: string) => TrnPath[]) | undefined;
  /**
   * The names each config defines, when the type's names are workspace-global (its TRN carries no
   * namespace or application), so that two configs cannot define one name.
   */
  globalNames: ((target: BuiltDeploymentTarget) => Iterable<string>) | false;
  /**
   * What applying asks to confirm: deleting an item, deleting one with open executions (or an
   * unknown number of them; one not counted asks nothing), and replacing one, with the note shown
   * beside its label.
   */
  confirms: false | "delete" | "deleteWithOpenExecutions" | { delete: true; replace: string };
  /** Whether another config in the run that plans an item keeps this config from deleting it. */
  claimedAcrossConfigs: boolean;
  /** Whether a run that deletes an item fails while another resource still uses it. */
  inUseChecked: boolean;
};

export type ManagedResource<Item = ManagedResourceItem> = ManagedResourcePolicy & {
  changeSetOf: (results: PlanResults) => ManagedResourceChangeSet<Item>;
  nameOf?: ((item: ManagedResourceItem) => string) | undefined;
  /** The namespace a planned item belongs to, owned by a resource of type `owner`. */
  namespace?:
    | {
        owner: ManagedResourceType;
        of(item: Item): string | undefined;
      }
    | undefined;
};

/** A `ManagedResource` whose namespace accessor reads the items of change set `C`. */
type ManagedResourceSpec<C extends ManagedResourceChangeSet<HasName>> = Omit<
  ManagedResource<HasName>,
  "changeSetOf" | "namespace" | keyof ManagedResourcePolicy
> & {
  changeSetOf: (results: PlanResults) => C;
  namespace?:
    | { owner: ManagedResourceType; of: (item: PlannedItem<C>) => string | undefined }
    | undefined;
};

function managedResource<
  C extends ManagedResourceChangeSet<HasName>,
  const P extends ManagedResourcePolicy,
>(
  resource: ManagedResourceSpec<C>,
  policy: P,
): ManagedResource<HasName> & { changeSetOf: (results: PlanResults) => C } & P {
  return { ...resource, ...policy };
}

type WorkflowJobFunctionChangeSet = PlanResults["workflow"]["jobFunctionChanges"] & {
  replaces: never[];
  deletes: PlanResults["workflow"]["jobFunctionDeletes"];
  lines: () => string[];
};

function workflowJobFunctionChangeSet(results: PlanResults): WorkflowJobFunctionChangeSet {
  const { workflow } = results;
  return {
    ...workflow.jobFunctionChanges,
    replaces: [],
    deletes: workflow.jobFunctionDeletes,
    lines: () => {
      const display = createChangeSet<HasName, HasName, HasName>("Workflow job functions");
      display.deletes.push(
        ...workflow.jobFunctionDeletes.map((del) => ({ name: del.jobFunctionName })),
      );
      return display.lines();
    },
  };
}

/**
 * Where each resource type's planned changes live in `PlanResults`, the
 * namespace each planned item belongs to, and the type's policy decisions.
 * The key order is the order confirmations and duplicate-name errors list the
 * types in; duplicate BigQuery datasets come after them.
 */
export const MANAGED_RESOURCES = {
  aigateway: managedResource(
    { changeSetOf: (results) => results.aiGateway.changeSet },
    {
      trnPath: (name) => `aigateway:${name}`,
      globalNames: (target) => target.application.aiGatewayServices.map((service) => service.name),
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  application: managedResource(
    { changeSetOf: (results) => results.app },
    {
      trnPath: (name) => `application:${name}`,
      globalNames: (target) => target.applications.map((application) => application.name),
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "auth.connection": managedResource(
    { changeSetOf: (results) => results.auth.changeSet.connection },
    {
      trnPath: (name) => `auth_connection:${name}`,
      globalNames: (target) =>
        target.application.authServices.flatMap((authService) =>
          Object.keys(authService.connections),
        ),
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "auth.hook": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.authHook,
      namespace: { owner: "auth.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (_, auth) => `auth:${auth}:hook:before_login`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "auth.idp_config": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.idpConfig,
      namespace: { owner: "auth.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (name, auth) => `auth:${auth}:idp_config:${name}`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "auth.machine_user": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.machineUser,
      namespace: { owner: "auth.service", of: (item) => item.request.authNamespace },
    },
    {
      trnPath: (name, auth) => `auth:${auth}:machine_user:${name}`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "auth.oauth2_client": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.oauth2Client,
      namespace: {
        owner: "auth.service",
        of: (item) => ("request" in item ? item.request : item.deleteRequest).namespaceName,
      },
    },
    {
      trnPath: (name, auth) => `auth:${auth}:oauth2_client:${name}`,
      globalNames: false,
      confirms: { delete: true, replace: "client type change" },
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "auth.scim": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.scim,
      namespace: { owner: "auth.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (_, auth) => `auth:${auth}:scim_config`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "auth.scim_resource": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.scimResource,
      namespace: { owner: "auth.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (name, auth) => `auth:${auth}:scim_resource:${name}`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "auth.service": managedResource(
    { changeSetOf: (results) => results.auth.changeSet.service },
    {
      trnPath: (name) => `auth:${name}`,
      globalNames: (target) =>
        target.application.authServices.map((authService) => authService.config.name),
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "auth.user_profile_config": managedResource(
    {
      changeSetOf: (results) => results.auth.changeSet.userProfileConfig,
      namespace: { owner: "auth.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (_, auth) => `auth:${auth}:user_profile`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  executor: managedResource(
    { changeSetOf: (results) => results.executor.changeSet },
    {
      trnPath: (name) => `executor:${name}`,
      globalNames: (target) =>
        Object.values(target.application.executorService?.executors ?? {}).map(
          (executor) => executor.name,
        ),
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  function_registry: managedResource(
    { changeSetOf: (results) => results.functionRegistry.changeSet },
    {
      trnPath: (name) => `function_registry:${name}`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "idp.client": managedResource(
    {
      changeSetOf: (results) => results.idp.changeSet.client,
      namespace: {
        owner: "idp.service",
        of: (item) => ("request" in item ? item.request.namespaceName : item.namespaceName),
      },
    },
    {
      trnPath: (name, idp) => `idp:${idp}:client:${name}`,
      deletesWith: (name, idp) => [`vault:${idpClientVaultName(idp, name)}`],
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "idp.service": managedResource(
    { changeSetOf: (results) => results.idp.changeSet.service },
    {
      trnPath: (name) => `idp:${name}`,
      globalNames: (target) => target.application.idpServices.map((idp) => idp.name),
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "pipeline.resolver": managedResource(
    {
      changeSetOf: (results) => results.pipeline.changeSet.resolver,
      namespace: { owner: "pipeline.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (name, namespace) => `pipeline:${namespace}:resolver:${name}`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "pipeline.service": managedResource(
    { changeSetOf: (results) => results.pipeline.changeSet.service },
    {
      trnPath: (name) => `pipeline:${name}`,
      globalNames: (target) =>
        target.application.resolverServices.map((service) => service.namespace),
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "secret.secret": managedResource(
    {
      changeSetOf: (results) => results.secretManager.secretChangeSet,
      namespace: { owner: "secret.vault", of: (item) => item.vaultName },
    },
    {
      trnPath: (name, vault) => `vault:${vault}:secret:${name.slice(vault.length + 1)}`,
      globalNames: false,
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "secret.vault": managedResource(
    { changeSetOf: (results) => results.secretManager.vaultChangeSet },
    {
      trnPath: (name) => `vault:${name}`,
      globalNames: (target) => target.application.secrets.map((vault) => vault.vaultName),
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  staticwebsite: managedResource(
    { changeSetOf: (results) => results.staticWebsite.changeSet },
    {
      trnPath: (name) => `staticwebsite:${name}`,
      globalNames: (target) =>
        target.application.staticWebsiteServices.map((service) => service.name),
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "staticwebsite.custom_domain": managedResource(
    {
      changeSetOf: (results) => results.staticWebsite.customDomainChangeSet,
      namespace: {
        owner: "staticwebsite",
        of: (item) =>
          "staticWebsiteName" in item ? item.staticWebsiteName : item.request.staticWebsiteName,
      },
    },
    {
      trnPath: (name, website) => `staticwebsite:${website}:custom_domain:${name}`,
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "staticwebsite.custom_domain_transfer": managedResource(
    { changeSetOf: (results) => results.staticWebsite.customDomainTransferChangeSet },
    {
      trnPath: false,
      globalNames: false,
      confirms: false,
      // A transfer is planned only for a domain of a site its own config defines.
      claimedAcrossConfigs: false,
      inUseChecked: false,
    },
  ),
  "tailordb.gql_permission": managedResource(
    {
      changeSetOf: (results) => results.tailorDB.changeSet.gqlPermission,
      namespace: { owner: "tailordb.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (name, namespace) => tailorDBGqlPermissionPath(namespace, name),
      globalNames: false,
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "tailordb.replication": managedResource(
    { changeSetOf: (results) => results.tailorDBReplication.changeSet.replication },
    {
      trnPath: (name) => `tailordb_replication:${name}`,
      globalNames: (target) => target.application.dbReplications.map(({ name }) => name),
      confirms: { delete: true, replace: "replaced, which rewrites all its tables" },
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "tailordb.replication_destination": managedResource(
    { changeSetOf: (results) => results.tailorDBReplication.changeSet.destination },
    {
      trnPath: (name) => `tailordb_replication_destination:${name}`,
      globalNames: (target) => target.application.dbReplicationDestinations.map(({ name }) => name),
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
  "tailordb.service": managedResource(
    { changeSetOf: (results) => results.tailorDB.changeSet.service },
    {
      trnPath: (name) => `tailordb:${name}`,
      globalNames: (target) =>
        target.application.tailorDBServices.map((service) => service.namespace),
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  "tailordb.type": managedResource(
    {
      changeSetOf: (results) => results.tailorDB.changeSet.type,
      namespace: { owner: "tailordb.service", of: (item) => item.request.namespaceName },
    },
    {
      trnPath: (name, namespace) => tailorDBTablePath(namespace, name),
      globalNames: false,
      confirms: "delete",
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  workflow: managedResource(
    { changeSetOf: (results) => results.workflow.changeSet },
    {
      trnPath: (name) => `workflow:${name}`,
      globalNames: (target) =>
        Object.values(target.application.workflowService?.workflows ?? {}).map(
          (workflow) => workflow.name,
        ),
      confirms: "deleteWithOpenExecutions",
      claimedAcrossConfigs: true,
      inUseChecked: true,
    },
  ),
  workflow_job_function: {
    changeSetOf: workflowJobFunctionChangeSet,
    nameOf: (item) => ("jobFunctionName" in item ? item.jobFunctionName : item.name),
    trnPath: (name) => `workflow_job_function:${name}`,
    globalNames: (target) => target.bundledScripts.workflowJobs.keys(),
    confirms: false,
    claimedAcrossConfigs: true,
    inUseChecked: false,
  },
  workflow_job_function_execution_policy: managedResource(
    { changeSetOf: (results) => results.workflowExecutionPolicy.changeSet },
    {
      trnPath: (name) => `workflow_job_function_execution_policy:${name}`,
      globalNames: (target) =>
        Object.values(target.config.workflow?.executionPolicies ?? {}).map((policy) => policy.name),
      confirms: false,
      claimedAcrossConfigs: true,
      inUseChecked: false,
    },
  ),
} satisfies Record<ManagedResourceType, ManagedResource>;

export const MANAGED_RESOURCE_TYPES = Object.keys(MANAGED_RESOURCES) as ManagedResourceType[];

/**
 * Count the unchanged resources whose labels are rewritten.
 * @param results - Plan results for a single deployment
 * @returns Number of unchanged items carrying a label refresh
 */
export function countLabelRefreshes(results: PlanResults): number {
  return MANAGED_RESOURCE_TYPES.reduce(
    (count, resourceType) =>
      count +
      MANAGED_RESOURCES[resourceType]
        .changeSetOf(results)
        .unchanged.filter((item) => item.labelRefresh !== undefined).length,
    0,
  );
}

/** The change set `MANAGED_RESOURCES` maps resource type `T` to, with its items' own types. */
export type ManagedChangeSetOf<T extends ManagedResourceType> = ReturnType<
  (typeof MANAGED_RESOURCES)[T]["changeSetOf"]
>;

/** The resource types whose deletion fails while another resource still uses them. */
export type InUseCheckedResourceType = {
  [T in ManagedResourceType]: (typeof MANAGED_RESOURCES)[T]["inUseChecked"] extends true
    ? T
    : never;
}[ManagedResourceType];

/** The resource types whose names are workspace-global. */
export type GloballyNamedResourceType = {
  [T in ManagedResourceType]: (typeof MANAGED_RESOURCES)[T]["globalNames"] extends false
    ? never
    : T;
}[ManagedResourceType];

/**
 * Get the change set of one resource type, with its items' own types.
 * @param results - Plan results of one deployment
 * @param resourceType - The resource type
 * @returns The type's change set
 */
export function managedChangeSet<T extends ManagedResourceType>(
  results: PlanResults,
  resourceType: T,
): ManagedChangeSetOf<T> {
  return MANAGED_RESOURCES[resourceType].changeSetOf(results) as ManagedChangeSetOf<T>;
}

function managedResourceName(resource: ManagedResource, item: ManagedResourceItem): string {
  return resource.nameOf ? resource.nameOf(item) : (item as HasName).name;
}

/** A planned item's name, and the namespace it is in when it is in one. */
export type ManagedResourceRef = { namespace?: string | undefined; name: string };

/**
 * Name a planned item as `MANAGED_RESOURCES` does.
 * @param resourceType - The item's resource type
 * @param item - An item of that type's change set
 * @returns The item's name, and its namespace when it is in one
 */
export function managedResourceRef(
  resourceType: ManagedResourceType,
  item: ManagedResourceItem,
): ManagedResourceRef {
  const resource: ManagedResource = MANAGED_RESOURCES[resourceType];
  return { namespace: resource.namespace?.of(item), name: managedResourceName(resource, item) };
}

function importantResourceDeletion(
  resourceType: ManagedResourceType,
  item: ManagedResourceItem,
  action: ImportantResourceDeletion["action"],
  resourceLabel: string,
): ImportantResourceDeletion {
  const resource: ManagedResource = MANAGED_RESOURCES[resourceType];
  const owner = resource.namespace?.owner;
  const { namespace, name } = managedResourceRef(resourceType, item);
  return {
    resourceType,
    resourceLabel,
    resourceName: name,
    action,
    ...(owner &&
      namespace !== undefined && { parent: { resourceType: owner, resourceName: namespace } }),
  };
}

export function collectImportantResourceDeletions(
  results: PlanResults,
  owner: DeployOwner,
): ImportantResourceDeletion[] {
  const { app } = results;
  // A defineConfig() config that keeps its application deletes the others only when renamed.
  const keepsApplication =
    owner.kind === "application" &&
    app.creates.length + app.updates.length + app.unchanged.length > 0;
  return MANAGED_RESOURCE_TYPES.flatMap((resourceType) => {
    const resource: ManagedResource = MANAGED_RESOURCES[resourceType];
    const { confirms } = resource;
    if (confirms === false || (resourceType === "application" && keepsApplication)) return [];
    const label = MANAGED_RESOURCE_LABELS[resourceType];
    const changeSet = resource.changeSetOf(results);
    const deletes =
      confirms === "deleteWithOpenExecutions"
        ? changeSet.deletes.filter(({ openExecutions }) => openExecutions)
        : changeSet.deletes;
    return [
      ...deletes.map((item) => ({
        ...importantResourceDeletion(resourceType, item, "delete", label),
        openExecutions: item.openExecutions,
      })),
      ...(typeof confirms === "string"
        ? []
        : changeSet.replaces.map((item) =>
            importantResourceDeletion(
              resourceType,
              item,
              "replace",
              `${label} (${confirms.replace})`,
            ),
          )),
    ];
  });
}

type ManagedResourceGroup = ManagedResource & {
  resourceType: ManagedResourceType;
  changeSet: ManagedResourceChangeSet;
};

function managedResourceKey(
  group: ManagedResourceGroup,
  item: ManagedResourceItem,
  namespace: string | undefined,
): string {
  const name = managedResourceName(group, item);
  return namespace !== undefined
    ? `${group.resourceType}:${namespace}:${name}`
    : `${group.resourceType}:${name}`;
}

function managedNamespaceOwnerKey(
  group: ManagedResourceGroup,
  namespace: string | undefined,
): string | undefined {
  return group.namespace && namespace !== undefined
    ? `${group.namespace.owner}:${namespace}`
    : undefined;
}

function addManagedResourceClaims(
  claims: Set<string>,
  group: ManagedResourceGroup,
  item: ManagedResourceItem,
  namespace: string | undefined,
): void {
  claims.add(managedResourceKey(group, item, namespace));
  const namespaceOwnerKey = managedNamespaceOwnerKey(group, namespace);
  if (namespaceOwnerKey) {
    claims.add(namespaceOwnerKey);
  }
}

function retainDeletesNotClaimed(
  group: ManagedResourceGroup,
  otherClaims: ReadonlySet<string>,
): void {
  let writeIndex = 0;
  for (const item of group.changeSet.deletes) {
    const namespace = group.namespace?.of(item);
    const key = managedResourceKey(group, item, namespace);
    const namespaceOwnerKey = managedNamespaceOwnerKey(group, namespace);
    if (otherClaims.has(key) || (namespaceOwnerKey && otherClaims.has(namespaceOwnerKey))) {
      logger.debug(`Skipping delete of ${key}: still managed by another config in this deploy.`);
      continue;
    }
    group.changeSet.deletes[writeIndex] = item;
    writeIndex += 1;
  }
  group.changeSet.deletes.length = writeIndex;
}

function managedResourceGroups(results: PlanResults): ManagedResourceGroup[] {
  return MANAGED_RESOURCE_TYPES.filter(
    (resourceType) => MANAGED_RESOURCES[resourceType].claimedAcrossConfigs,
  ).map((resourceType) => ({
    ...MANAGED_RESOURCES[resourceType],
    resourceType,
    changeSet: MANAGED_RESOURCES[resourceType].changeSetOf(results),
  }));
}

export function dropCrossDeploymentManagedDeletes(
  deployments: ReadonlyArray<PlannedDeployment>,
): void {
  const groupsByDeployment = deployments.map((deployment) =>
    managedResourceGroups(deploymentPlanResults(deployment)),
  );
  const claimsByDeployment = groupsByDeployment.map((groups) =>
    groups.reduce((claims, group) => {
      for (const item of [
        ...group.changeSet.creates,
        ...group.changeSet.updates,
        ...group.changeSet.replaces,
      ]) {
        addManagedResourceClaims(claims, group, item, group.namespace?.of(item));
      }
      for (const item of group.changeSet.unchanged) {
        addManagedResourceClaims(claims, group, item, undefined);
      }
      return claims;
    }, new Set<string>()),
  );

  groupsByDeployment.forEach((groups, deploymentIndex) => {
    const otherClaims = new Set<string>();
    claimsByDeployment.forEach((claims, claimIndex) => {
      if (claimIndex === deploymentIndex) {
        return;
      }
      for (const claim of claims) {
        otherClaims.add(claim);
      }
    });

    for (const group of groups) {
      retainDeletesNotClaimed(group, otherClaims);
    }
  });
}

function collectDeploymentResourceOwners(
  deployments: ReadonlyArray<PlannedDeployment>,
): Set<string> {
  const owners = new Set<string>();
  for (const deployment of deployments) {
    for (const owner of collectResourceOwners(deploymentPlanResults(deployment))) {
      owners.add(owner);
    }
  }
  return owners;
}

/**
 * Append a delete to `app.deletes` for each application that taking over its
 * resources leaves empty (see `computeRenamedAppDeletions`), unless a
 * deployment already deletes it.
 * @param deployments - Planned deployments of this run
 */
export function scheduleRenamedAppDeletes(deployments: ReadonlyArray<PlannedDeployment>): void {
  const protectedAppNames = new Set(
    deployments.flatMap((deployment) => deployment.applications.map(({ name }) => name)),
  );
  const resourceOwners = collectDeploymentResourceOwners(deployments);
  const scheduled = new Set(
    deployments.flatMap((deployment) => deployment.app.deletes.map((del) => del.name)),
  );

  for (const deployment of deployments) {
    const conflicts = collectOwnerConflicts(deploymentPlanResults(deployment));
    for (const name of computeRenamedAppDeletions({
      conflicts,
      resourceOwners,
      protectedAppNames,
    })) {
      if (scheduled.has(name)) {
        continue;
      }
      scheduled.add(name);
      deployment.app.deletes.push({
        name,
        request: {
          workspaceId: deployment.tailorDB.context.workspaceId,
          applicationName: name,
        },
      });
    }
  }
}
