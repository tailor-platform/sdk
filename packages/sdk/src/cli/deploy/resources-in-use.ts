import { Subgraph_ServiceType } from "@tailor-platform/tailor-proto/application_resource_pb";
import { PipelineResolverView } from "@tailor-platform/tailor-proto/pipeline_pb";
import { partition } from "es-toolkit/array";
import {
  getAuthSCIMConfigOrNull,
  getAuthSCIMResourcesOrEmpty,
  getUserProfileConfigOrNull,
  listAuthIDPConfigsTolerant,
} from "#/cli/deploy/auth-readers";
import { CLIError } from "#/cli/errors/errors";
import { fetchAll, fetchAllTolerant, getOrNull, type OperatorClient } from "#/cli/platform/client";
import { protoSubgraph } from "./application";
import { authSCIMConfigName, authUserProfileConfigName, builtinIdPClientSecret } from "./auth";
import { idpClientVaultName } from "./idp";
import { isWorkspaceManaged, sdkNameLabelKey } from "./label";
import { MANAGED_RESOURCE_LABELS, type ManagedResourceType } from "./managed-resource-type";
import {
  MANAGED_RESOURCES,
  managedChangeSet,
  managedResourceRef,
  type InUseCheckedResourceType,
  type ManagedChangeSetOf,
  type ManagedResourceRef,
} from "./managed-resources";
import { sdkKeepLabelKey, type ProtectedResources } from "./protection-label";
import { isRecreated } from "./tailordb/plan";
import type { PlannedDeployment, PlanResults } from "./apply-phases";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  AuthIDPConfigSchema,
  AuthInvokerSchema,
  AuthSCIMConfigSchema,
  AuthSCIMResourceSchema,
  UserProfileProviderConfigSchema,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import type { ExecutorExecutorSchema } from "@tailor-platform/tailor-proto/executor_resource_pb";
import type { PipelineResolverSchema } from "@tailor-platform/tailor-proto/pipeline_resource_pb";
import type { SecretValueSchema } from "@tailor-platform/tailor-proto/secret_manager_resource_pb";

type ResourceDeletePlan = PlanResults &
  Pick<PlannedDeployment, "owner" | "application" | "applications" | "kept">;

type ResourceKey<T extends string> = {
  resourceType: T;
  namespace?: string | undefined;
  name: string;
};

type ResourceRef = ResourceKey<InUseCheckedResourceType>;

type CheckedResource = {
  label: (ref: ResourceRef) => string;
  /** The deleted items references can name, when not every planned delete of the type. */
  deletedRefs?: (plan: ResourceDeletePlan) => ManagedResourceRef[];
};

function typeLabel(ref: ResourceRef): string {
  return `${MANAGED_RESOURCE_LABELS[ref.resourceType]} "${ref.name}"`;
}

function idpConfigLabel(ref: ResourceKey<string>): string {
  return `IdP config "${ref.name}" of Auth service "${ref.namespace}"`;
}

function plannedDeleteRefs(
  plan: ResourceDeletePlan,
  resourceType: ManagedResourceType,
): ManagedResourceRef[] {
  return managedChangeSet(plan, resourceType).deletes.map((item) =>
    managedResourceRef(resourceType, item),
  );
}

const CHECKED_RESOURCES: Record<InUseCheckedResourceType, CheckedResource> = {
  "auth.service": { label: typeLabel },
  "tailordb.service": { label: typeLabel },
  "pipeline.service": { label: typeLabel },
  "idp.service": { label: typeLabel },
  "idp.client": {
    label: ({ namespace, name }) => `IdP client "${name}" of IdP service "${namespace}"`,
  },
  "auth.idp_config": { label: idpConfigLabel },
  "auth.machine_user": {
    label: ({ namespace, name }) => `Machine user "${name}" of Auth service "${namespace}"`,
  },
  "tailordb.type": {
    label: ({ namespace, name }) => `TailorDB table "${name}" in namespace "${namespace}"`,
    deletedRefs: (plan) =>
      plannedDeleteRefs(plan, "tailordb.type").filter(
        (ref) => !isRecreated(plan.tailorDB.changeSet, ref.namespace ?? "", ref.name),
      ),
  },
  "pipeline.resolver": {
    label: ({ namespace, name }) => `Resolver "${name}" in namespace "${namespace}"`,
  },
  workflow: { label: typeLabel },
  application: { label: typeLabel },
  "secret.secret": {
    label: ({ namespace, name }) => `Secret "${name}" in vault "${namespace}"`,
    deletedRefs: (plan) =>
      managedChangeSet(plan, "secret.secret").deletes.map(({ vaultName, secretName }) => ({
        namespace: vaultName,
        name: secretName,
      })),
  },
};

type UserResourceType =
  | Extract<
      ManagedResourceType,
      | "executor"
      | "pipeline.resolver"
      | "aigateway"
      | "auth.idp_config"
      | "auth.scim"
      | "auth.user_profile_config"
      | "auth.scim_resource"
    >
  | "telemetryrouter.otlp_exporter";

type ResourceUser = ResourceKey<UserResourceType>;

const USER_LABELS: Record<UserResourceType, (user: ResourceUser) => string> = {
  executor: ({ name }) => `executor "${name}"`,
  "pipeline.resolver": ({ namespace, name }) => `resolver "${name}" in namespace "${namespace}"`,
  aigateway: ({ name }) => `AI gateway "${name}"`,
  "auth.idp_config": idpConfigLabel,
  "auth.scim": ({ namespace }) => `SCIM config of Auth service "${namespace}"`,
  "auth.user_profile_config": ({ namespace }) =>
    `user profile config of Auth service "${namespace}"`,
  "auth.scim_resource": ({ namespace, name }) =>
    `SCIM resource "${name}" of Auth service "${namespace}"`,
  "telemetryrouter.otlp_exporter": ({ name }) => `OTLP exporter "${name}"`,
};

type ResourceUse = ResourceRef & {
  /** Application that uses the resource, absent for a user no application manages. */
  application?: string | undefined;
  /** Set when a workspace config deploys the user. */
  workspace?: true | undefined;
  /** Resource that uses it, absent when the application itself references it. */
  usedBy?: ResourceUser | undefined;
};

type ResourceDeletingCommand = "deploy" | "remove";

const IN_USE_SUGGESTIONS: Record<ResourceDeletingCommand, string> = {
  deploy:
    "Keep each listed resource in the config that defines it, or deploy the applications that use it so that they stop using it, first or in the same run.",
  remove:
    "Remove the applications that use each listed resource, or deploy them so that they stop using it, then run remove again.",
};

const OWN_APPLICATION_SUGGESTION =
  "An application that an executor in its own config still targets is deleted because that config no longer defines or references a TailorDB namespace, resolver namespace, IdP, or Auth service, so add one of them back to that config or remove that executor from it.";

const APPLICATION_IDP_CONFIG_SUGGESTION =
  "An application that references an Auth service as external authenticates with the IdP config that the Auth service's idProvider names, and switches to a renamed one only in a deploy that also includes the config defining that Auth service, so deploy them together or keep the idProvider name.";

const WORKSPACE_USER_SUGGESTION =
  "An executor, resolver, AI gateway, or Auth service listed as the workspace config's is deployed by that config, so remove its reference to the resource there.";

const UNMANAGED_USER_SUGGESTION =
  "An OTLP exporter, or an executor, resolver, AI gateway, or Auth service listed without an application, is not deployed by the SDK, so change or delete it outside the SDK.";

const KEEP_USED_RESOURCE = `To keep a listed resource that something with the "${sdkKeepLabelKey}" label uses`;

const DELETE_PROTECTED_USER =
  "To delete it, delete what uses it too: with the tool that manages that or, when the SDK deployed it, by removing its label so that a deploy or remove of its config deletes it.";

const PROTECTED_USER_SUGGESTIONS: Record<ResourceDeletingCommand, string> = {
  deploy: `${KEEP_USED_RESOURCE}, keep it in the config or label it too. When the deploy also deletes the service or vault that contains it, label that instead. ${DELETE_PROTECTED_USER}`,
  remove: `${KEEP_USED_RESOURCE}, label it too or, when a service or vault contains it, label that instead. ${DELETE_PROTECTED_USER}`,
};

function isProtectedUser(use: ResourceUse, protection: ProtectedResources): boolean {
  const user: ResourceKey<UserResourceType | "application"> = use.usedBy ?? {
    resourceType: "application",
    name: use.application ?? "",
  };
  if (user.resourceType === "telemetryrouter.otlp_exporter") return false;
  const { trnPath } = MANAGED_RESOURCES[user.resourceType];
  return protection.covers(trnPath(user.name, user.namespace ?? ""));
}

function inUseSuggestion(
  uses: ReadonlyArray<ResourceUse>,
  command: ResourceDeletingCommand,
  protection: ProtectedResources,
): string {
  const [protectedUses, otherUses] = partition(uses, (use) => isProtectedUser(use, protection));
  return [
    ...(otherUses.length > 0 ? [unprotectedUseSuggestion(otherUses, command)] : []),
    ...(protectedUses.length > 0 ? [PROTECTED_USER_SUGGESTIONS[command]] : []),
  ].join(" ");
}

function unprotectedUseSuggestion(
  uses: ReadonlyArray<ResourceUse>,
  command: ResourceDeletingCommand,
): string {
  const usesOwnApplication = (use: ResourceUse) =>
    command === "deploy" && use.resourceType === "application" && use.application === use.name;
  const namesNoApplication = command === "remove" && uses.every((use) => !use.application);
  const deletedAuthServices = new Set(
    uses.filter((use) => use.resourceType === "auth.service").map((use) => use.name),
  );
  const authenticatesWithIdPConfig = (use: ResourceUse) =>
    command === "deploy" &&
    use.resourceType === "auth.idp_config" &&
    !use.usedBy &&
    !deletedAuthServices.has(use.namespace ?? "");
  return [
    ...(namesNoApplication ||
    uses.every((use) => usesOwnApplication(use) || authenticatesWithIdPConfig(use))
      ? []
      : [IN_USE_SUGGESTIONS[command]]),
    ...(uses.some(usesOwnApplication) ? [OWN_APPLICATION_SUGGESTION] : []),
    ...(uses.some(authenticatesWithIdPConfig) ? [APPLICATION_IDP_CONFIG_SUGGESTION] : []),
    ...(uses.some((use) => use.workspace) ? [WORKSPACE_USER_SUGGESTION] : []),
    ...(uses.every((use) => use.application || use.workspace) ? [] : [UNMANAGED_USER_SUGGESTION]),
  ].join(" ");
}

const SUBGRAPH_RESOURCE_TYPES = new Map<Subgraph_ServiceType, InUseCheckedResourceType>([
  [Subgraph_ServiceType.TAILORDB, "tailordb.service"],
  [Subgraph_ServiceType.PIPELINE, "pipeline.service"],
  [Subgraph_ServiceType.IDP, "idp.service"],
]);

function refKey(ref: ResourceKey<ManagedResourceType>): string {
  return JSON.stringify([ref.resourceType, ref.namespace ?? "", ref.name]);
}

function servicesOf(
  authNamespace: string | undefined,
  subgraphs: ReadonlyArray<ReturnType<typeof protoSubgraph>>,
): ResourceRef[] {
  const auth: ResourceRef[] = authNamespace
    ? [{ resourceType: "auth.service", name: authNamespace }]
    : [];
  const subgraphServices = subgraphs.flatMap(({ serviceType, serviceNamespace }) => {
    const resourceType = SUBGRAPH_RESOURCE_TYPES.get(serviceType);
    return resourceType ? [{ resourceType, name: serviceNamespace }] : [];
  });
  return [...auth, ...subgraphServices];
}

type ApplicationAuth = {
  authNamespace?: string | undefined;
  authIdpConfigName?: string | undefined;
};

function idpConfigRefs(auth: ApplicationAuth): ResourceRef[] {
  return auth.authNamespace && auth.authIdpConfigName
    ? [
        {
          resourceType: "auth.idp_config",
          namespace: auth.authNamespace,
          name: auth.authIdpConfigName,
        },
      ]
    : [];
}

function applicationUses(deployments: ReadonlyArray<ResourceDeletePlan>): ResourceUse[] {
  const writtenRequests = new Map(
    deployments.flatMap(({ app }) =>
      [...app.creates, ...app.updates, ...app.unchanged].map(
        (entry) => [entry.name, entry.request] as const,
      ),
    ),
  );
  const deletedNames = new Set(runDeleteRefs(deployments, "application").map(({ name }) => name));
  const writtenUses = deployments.flatMap(({ applications }) =>
    applications.flatMap((application) => {
      const request = writtenRequests.get(application.name);
      if (!request) return [];
      return [
        ...servicesOf(application.authNamespace, application.subgraphs.map(protoSubgraph)),
        ...idpConfigRefs(request),
      ].map((ref) => ({ ...ref, application: application.name }));
    }),
  );
  const recorded = new Map(
    deployments
      .flatMap(({ app }) => app.existingApplications)
      .map((existing) => [existing.name, existing]),
  );
  const recordedUses = [...recorded.values()]
    .filter((existing) => !writtenRequests.has(existing.name) && !deletedNames.has(existing.name))
    .flatMap((existing) =>
      [...servicesOf(existing.authNamespace, existing.subgraphs), ...idpConfigRefs(existing)].map(
        (ref) => ({ ...ref, application: existing.name }),
      ),
    );
  return [...writtenUses, ...recordedUses];
}

/** Who deploys a user: the application of a `defineConfig()` config, a workspace config, or neither. */
type UserOwner = { application: string | undefined; workspace?: true };

/** A resource that uses others, in the version the workspace has after the run. */
type FinalUser<T> = UserOwner & {
  resource: T;
  name: string;
  namespace?: string | undefined;
};

function deploymentUserOwner(deployment: Pick<ResourceDeletePlan, "owner">): UserOwner {
  return deployment.owner.kind === "workspace"
    ? { application: undefined, workspace: true }
    : { application: deployment.owner.name };
}

function labelledUserOwner(labels: Record<string, string> | undefined): UserOwner {
  return isWorkspaceManaged(labels)
    ? { application: undefined, workspace: true }
    : { application: labels?.[sdkNameLabelKey] };
}

type UserName = Pick<FinalUser<unknown>, "namespace" | "name">;

function userKey(user: UserName): string {
  return JSON.stringify([user.namespace ?? "", user.name]);
}

function finalUsers<T>(
  planned: ReadonlyArray<FinalUser<T>>,
  deleted: ReadonlyArray<UserName>,
  recorded: ReadonlyArray<FinalUser<T>>,
): FinalUser<T>[] {
  const rewritten = new Set([...planned, ...deleted].map(userKey));
  const kept = new Map(
    recorded.filter((user) => !rewritten.has(userKey(user))).map((user) => [userKey(user), user]),
  );
  return [...planned, ...kept.values()];
}

function labelledUsers<T>(
  records: ReadonlyArray<
    [string, { resource: T; allLabels?: Record<string, string> | undefined } | undefined]
  >,
): FinalUser<T>[] {
  return records.flatMap(([name, entry]) =>
    entry ? [{ resource: entry.resource, name, ...labelledUserOwner(entry.allLabels) }] : [],
  );
}

type WrittenItem<R extends ManagedResourceType> =
  | ManagedChangeSetOf<R>["creates"][number]
  | ManagedChangeSetOf<R>["updates"][number];

function plannedUsers<R extends UserResourceType & ManagedResourceType, T>(
  deployment: ResourceDeletePlan,
  resourceType: R,
  resourceOf: (entry: WrittenItem<R>) => T,
): FinalUser<T>[] {
  const { creates, updates } = managedChangeSet(deployment, resourceType);
  const entries: ReadonlyArray<WrittenItem<R>> = [...creates, ...updates];
  return entries.map((entry) => ({
    ...managedResourceRef(resourceType, entry),
    resource: resourceOf(entry),
    ...deploymentUserOwner(deployment),
  }));
}

function runDeleteRefs(
  deployments: ReadonlyArray<ResourceDeletePlan>,
  resourceType: ManagedResourceType,
): ManagedResourceRef[] {
  return deployments.flatMap((plan) => plannedDeleteRefs(plan, resourceType));
}

type NamedResource<T> = Pick<FinalUser<T>, "resource" | "name">;

type NamespaceServices = ReadonlyMap<
  string,
  { allLabels?: Record<string, string> | undefined } | undefined
>;

async function recordedUsers<T>(
  services: NamespaceServices,
  fetchResources: (namespace: string) => Promise<NamedResource<T>[]>,
): Promise<FinalUser<T>[]> {
  const users = await Promise.all(
    [...services].map(async ([namespace, service]) =>
      (await fetchResources(namespace)).map((user) => ({
        ...user,
        namespace,
        ...labelledUserOwner(service?.allLabels),
      })),
    ),
  );
  return users.flat();
}

function usesOf<T>(
  users: ReadonlyArray<FinalUser<T>>,
  resourceType: UserResourceType,
  refsOf: (resource: T) => ResourceRef[],
): ResourceUse[] {
  return users.flatMap((user) =>
    refsOf(user.resource).map((ref) => ({
      ...ref,
      ...(user.application ? { application: user.application } : {}),
      ...(user.workspace ? { workspace: user.workspace } : {}),
      usedBy: {
        resourceType,
        ...(user.namespace === undefined ? {} : { namespace: user.namespace }),
        name: user.name,
      },
    })),
  );
}

function invokerRefs(
  invoker: MessageInitShape<typeof AuthInvokerSchema> | undefined,
): ResourceKey<"auth.machine_user">[] {
  return invoker?.namespace && invoker.machineUserName
    ? [
        {
          resourceType: "auth.machine_user",
          namespace: invoker.namespace,
          name: invoker.machineUserName,
        },
      ]
    : [];
}

function secretRefs(
  secret: MessageInitShape<typeof SecretValueSchema> | undefined,
): ResourceKey<"secret.secret">[] {
  return secret
    ? [{ resourceType: "secret.secret", namespace: secret.vaultName, name: secret.secretKey ?? "" }]
    : [];
}

function tableRef(namespace: string | undefined, name: string | undefined): ResourceRef {
  return { resourceType: "tailordb.type", namespace, name: name ?? "" };
}

type ExecutorInit = MessageInitShape<typeof ExecutorExecutorSchema>;

function triggerRefs(triggerConfig: ExecutorInit["triggerConfig"]): ResourceRef[] {
  const refs: ResourceRef[] = [];
  const trigger = triggerConfig?.config;
  const typed = trigger?.case === "event" ? trigger.value.typedConfig : undefined;
  switch (typed?.case) {
    case "tailordb":
      refs.push(tableRef(typed.value.namespaceName, typed.value.typeName));
      break;
    case "pipeline":
      refs.push({
        resourceType: "pipeline.resolver",
        namespace: typed.value.namespaceName,
        name: typed.value.resolverName ?? "",
      });
      break;
    case "idp":
      refs.push({ resourceType: "idp.service", name: typed.value.namespaceName ?? "" });
      break;
    case "workflow":
      refs.push({ resourceType: "workflow", name: typed.value.workflowName ?? "" });
      break;
    case "auth":
      refs.push({ resourceType: "auth.service", name: typed.value.namespaceName ?? "" });
      break;
    case undefined:
      break;
  }
  return refs;
}

const EXECUTOR_TARGET_RESOURCE_TYPES = [
  "auth.machine_user",
  "application",
  "workflow",
  "secret.secret",
] as const satisfies InUseCheckedResourceType[];

type ExecutorTargetRef = ResourceKey<(typeof EXECUTOR_TARGET_RESOURCE_TYPES)[number]>;

function targetRefs(targetConfig: ExecutorInit["targetConfig"]): ExecutorTargetRef[] {
  const refs: ExecutorTargetRef[] = [];
  const target = targetConfig?.config;
  switch (target?.case) {
    case "function":
      refs.push(...invokerRefs(target.value.invoker));
      break;
    case "tailorGraphql":
      refs.push({ resourceType: "application", name: target.value.appName ?? "" });
      refs.push(...invokerRefs(target.value.invoker));
      break;
    case "workflow":
      refs.push({ resourceType: "workflow", name: target.value.workflowName ?? "" });
      refs.push(...invokerRefs(target.value.invoker));
      break;
    case "webhook":
      refs.push(...secretRefs(target.value.secret));
      for (const header of target.value.headers ?? []) {
        if (header.value?.case === "secretValue") refs.push(...secretRefs(header.value.value));
      }
      break;
    case undefined:
      break;
  }
  return refs;
}

function aiGatewayUses(deployments: ReadonlyArray<ResourceDeletePlan>): ResourceUse[] {
  const gateways = finalUsers<{ authNamespace?: string | undefined }>(
    deployments.flatMap((deployment) =>
      plannedUsers(deployment, "aigateway", (entry) => ({
        authNamespace: entry.request.authNamespace,
      })),
    ),
    runDeleteRefs(deployments, "aigateway"),
    labelledUsers(
      deployments.flatMap(({ aiGateway }) => Object.entries(aiGateway.existingGateways)),
    ),
  );
  return usesOf(gateways, "aigateway", (gateway) =>
    gateway.authNamespace ? [{ resourceType: "auth.service", name: gateway.authNamespace }] : [],
  );
}

type WorkspaceUsesParams = {
  deployments: ReadonlyArray<ResourceDeletePlan>;
  client: OperatorClient;
  workspaceId: string;
};

type ExecutorUsesParams = WorkspaceUsesParams & {
  /** Whether the run deletes a resource that an executor's operation can name. */
  readTargets: boolean;
};

async function executorUses(params: ExecutorUsesParams): Promise<ResourceUse[]> {
  const { deployments, client, workspaceId, readTargets } = params;
  const planned = deployments.flatMap((deployment) =>
    plannedUsers(deployment, "executor", (entry) => entry.request.executor ?? {}),
  );
  const listed = finalUsers(
    [],
    [...planned, ...runDeleteRefs(deployments, "executor")],
    labelledUsers(
      deployments.flatMap(({ executor }) => Object.entries(executor.existingExecutors)),
    ),
  );
  const details = new Map(
    deployments.flatMap(({ executor }) => [...executor.existingExecutorDetails]),
  );
  const fetchTarget = async (name: string) => {
    const response = await getOrNull(() => client.getExecutorExecutor({ workspaceId, name }));
    return response?.executor?.targetConfig;
  };
  const listedTargets = await Promise.all(
    (readTargets ? listed : []).map(async (user) => ({
      ...user,
      resource: details.get(user.name)?.targetConfig ?? (await fetchTarget(user.name)),
    })),
  );
  return [
    ...usesOf(planned, "executor", ({ triggerConfig, targetConfig }) => [
      ...triggerRefs(triggerConfig),
      ...targetRefs(targetConfig),
    ]),
    ...usesOf(listed, "executor", ({ triggerConfig }) => triggerRefs(triggerConfig)),
    ...usesOf(listedTargets, "executor", targetRefs),
  ];
}

async function resolverUses(params: WorkspaceUsesParams): Promise<ResourceUse[]> {
  const { deployments, client, workspaceId } = params;
  const planned = deployments.flatMap((deployment) =>
    plannedUsers(deployment, "pipeline.resolver", (entry) => entry.request.pipelineResolver ?? {}),
  );
  const deletedNamespaces = new Set(
    runDeleteRefs(deployments, "pipeline.service").map(({ name }) => name),
  );
  const runResolvers = deployments.flatMap((deployment) =>
    [...deployment.pipeline.existingResolvers].flatMap(([namespace, { existingResolverDetails }]) =>
      deletedNamespaces.has(namespace)
        ? []
        : [...existingResolverDetails].flatMap(([name, resource]) =>
            resource ? [{ resource, name, namespace, ...deploymentUserOwner(deployment) }] : [],
          ),
    ),
  );
  const keptNamespaces = new Set(
    deployments.flatMap(({ kept }) =>
      kept.flatMap(({ resourceType, namespace }) =>
        resourceType === "pipeline.resolver" ? [namespace] : [],
      ),
    ),
  );
  const runNamespaces = new Set(
    deployments.flatMap(({ pipeline }) =>
      [...pipeline.existingResolvers.keys()].filter((namespace) => !keptNamespaces.has(namespace)),
    ),
  );
  const otherServices = new Map(
    deployments
      .flatMap(({ pipeline }) => Object.entries(pipeline.existingServices))
      .filter(([namespace]) => !runNamespaces.has(namespace)),
  );
  const others = await recordedUsers(otherServices, async (namespace) => {
    const resolvers = await fetchAllTolerant(async (pageToken, maxPageSize) => {
      const { pipelineResolvers, nextPageToken } = await client.listPipelineResolvers({
        workspaceId,
        namespaceName: namespace,
        pipelineResolverView: PipelineResolverView.FULL,
        pageToken,
        pageSize: maxPageSize,
      });
      return [pipelineResolvers, nextPageToken];
    });
    return resolvers.map((resource) => ({ resource, name: resource.name }));
  });
  const resolvers = finalUsers<MessageInitShape<typeof PipelineResolverSchema>>(
    planned,
    runDeleteRefs(deployments, "pipeline.resolver"),
    [...runResolvers, ...others],
  );
  return usesOf(resolvers, "pipeline.resolver", (resolver) =>
    (resolver.pipelines ?? []).flatMap((step) => invokerRefs(step.invoker)),
  );
}

function remainingAuthServices(deployments: ReadonlyArray<ResourceDeletePlan>): NamespaceServices {
  const deletedServices = new Set(
    runDeleteRefs(deployments, "auth.service").map(({ name }) => name),
  );
  return new Map(
    deployments
      .flatMap(({ auth }) => Object.entries(auth.existingServices))
      .filter(([namespace]) => !deletedServices.has(namespace)),
  );
}

type AuthUserType = Extract<UserResourceType, `auth.${string}`>;

function finalAuthUsers<R extends AuthUserType, T>(
  deployments: ReadonlyArray<ResourceDeletePlan>,
  resourceType: R,
  resourceOf: (entry: WrittenItem<R>) => T,
  recorded: ReadonlyArray<FinalUser<T>>,
): FinalUser<T>[] {
  return finalUsers(
    deployments.flatMap((deployment) => plannedUsers(deployment, resourceType, resourceOf)),
    runDeleteRefs(deployments, resourceType),
    recorded,
  );
}

function plannedIdPConfig(
  entry: WrittenItem<"auth.idp_config">,
): MessageInitShape<typeof AuthIDPConfigSchema> {
  const { idpConfig } = entry;
  if (idpConfig.kind !== "BuiltInIdP") return entry.request.idpConfig ?? {};
  // A built-in IdP's request gets its config only at apply time.
  return {
    config: {
      config: { case: "oidc", value: { clientSecretKey: builtinIdPClientSecret(idpConfig) } },
    },
  };
}

async function idpConfigUses(params: WorkspaceUsesParams): Promise<ResourceUse[]> {
  const { deployments, client, workspaceId } = params;
  const recorded = await recordedUsers(remainingAuthServices(deployments), async (namespace) => {
    const idpConfigs = await listAuthIDPConfigsTolerant(client, workspaceId, namespace);
    return idpConfigs.map((resource) => ({ resource, name: resource.name }));
  });
  const idpConfigs = finalAuthUsers(deployments, "auth.idp_config", plannedIdPConfig, recorded);
  return usesOf(idpConfigs, "auth.idp_config", (idpConfig) => {
    const config = idpConfig.config?.config;
    return secretRefs(config?.case === "oidc" ? config.value.clientSecretKey : undefined);
  });
}

async function scimConfigUses(params: WorkspaceUsesParams): Promise<ResourceUse[]> {
  const { deployments, client, workspaceId } = params;
  const recorded = await recordedUsers(remainingAuthServices(deployments), async (namespace) => {
    const scimConfig = await getAuthSCIMConfigOrNull(client, workspaceId, namespace);
    return scimConfig ? [{ resource: scimConfig, name: authSCIMConfigName(namespace) }] : [];
  });
  const scimConfigs = finalAuthUsers(
    deployments,
    "auth.scim",
    (entry): MessageInitShape<typeof AuthSCIMConfigSchema> => entry.request.scimConfig ?? {},
    recorded,
  );
  return usesOf(scimConfigs, "auth.scim", (scimConfig) => {
    const authorization = scimConfig.authorizationConfig;
    return secretRefs(authorization?.case === "bearerSecret" ? authorization.value : undefined);
  });
}

async function authTableUses(params: WorkspaceUsesParams): Promise<ResourceUse[]> {
  const { deployments, client, workspaceId } = params;
  const services = remainingAuthServices(deployments);
  const [recordedUserProfiles, recordedSCIMResources] = await Promise.all([
    recordedUsers(services, async (namespace) => {
      const resource = await getUserProfileConfigOrNull(client, workspaceId, namespace);
      return resource ? [{ resource, name: authUserProfileConfigName(namespace) }] : [];
    }),
    recordedUsers(services, async (namespace) => {
      const resources = await getAuthSCIMResourcesOrEmpty(client, workspaceId, namespace);
      return resources.map((resource) => ({ resource, name: resource.name }));
    }),
  ]);
  const userProfiles = finalAuthUsers(
    deployments,
    "auth.user_profile_config",
    (entry): MessageInitShape<typeof UserProfileProviderConfigSchema> =>
      entry.request.userProfileProviderConfig ?? {},
    recordedUserProfiles,
  );
  const scimResources = finalAuthUsers(
    deployments,
    "auth.scim_resource",
    (entry): MessageInitShape<typeof AuthSCIMResourceSchema> => entry.request.scimResource ?? {},
    recordedSCIMResources,
  );
  return [
    ...usesOf(userProfiles, "auth.user_profile_config", (userProfile) => {
      const provider = userProfile.config?.config;
      return provider?.case === "tailordb"
        ? [tableRef(provider.value.namespace, provider.value.type)]
        : [];
    }),
    ...usesOf(scimResources, "auth.scim_resource", (resource) => [
      tableRef(resource.tailorDbNamespace, resource.tailorDbType),
    ]),
  ];
}

async function otlpExporterUses(params: WorkspaceUsesParams): Promise<ResourceUse[]> {
  const { client, workspaceId } = params;
  const exporters = await fetchAll(async (pageToken, maxPageSize) => {
    const { otlpExporters, nextPageToken } = await client.listOTLPExporters({
      workspaceId,
      pageToken,
      pageSize: maxPageSize,
    });
    return [otlpExporters, nextPageToken];
  });
  return usesOf(
    exporters.map((resource) => ({ resource, name: resource.name, application: undefined })),
    "telemetryrouter.otlp_exporter",
    (exporter) => secretRefs(exporter.auth?.method.value?.secretValue),
  );
}

function idpClientUses(
  uses: ReadonlyArray<ResourceUse>,
  clients: ReadonlyArray<ResourceRef>,
): ResourceUse[] {
  const secretUses = uses.filter(({ resourceType }) => resourceType === "secret.secret");
  return clients.flatMap((client) => {
    // Deleting an IdP client also deletes the vault that holds its secret.
    const vaultName = idpClientVaultName(client.namespace ?? "", client.name);
    return secretUses
      .filter(({ namespace }) => namespace === vaultName)
      .map((use) => ({ ...use, ...client }));
  });
}

function useOwner(use: ResourceUse): string {
  if (use.workspace) return " of the workspace config";
  return use.application ? ` of application "${use.application}"` : "";
}

function describeUse(use: ResourceUse): string {
  const user = use.usedBy
    ? `${USER_LABELS[use.usedBy.resourceType](use.usedBy)}${useOwner(use)}`
    : `application "${use.application}"`;
  return `${CHECKED_RESOURCES[use.resourceType].label(use)} cannot be deleted: ${user} still uses it.`;
}

type AssertResourcesNotInUseParams = {
  /** Planned deployments of a deploy run, or the plan of a removal. */
  deployments: ReadonlyArray<ResourceDeletePlan>;
  /** Command whose run deletes the resources. */
  command: ResourceDeletingCommand;
  protection: ProtectedResources;
  client: OperatorClient;
  workspaceId: string;
};

/**
 * Reject a run that deletes a resource still in use: an Auth service, TailorDB namespace,
 * resolver namespace, or IdP that an application references; an Auth IdP config that an
 * application authenticates with; an Auth service that an AI gateway authenticates against; a
 * machine user that an executor or resolver runs as; a TailorDB table, resolver, IdP, Auth
 * service, or workflow that an executor subscribes to or runs; an application that an
 * executor's GraphQL operation targets; a Secret Manager secret that a webhook executor, an Auth
 * service's OIDC IdP or SCIM config, or an OTLP exporter names; an IdP client whose secret one of
 * those or an Auth service's built-in IdP config uses; or a TailorDB table that an Auth service's
 * user profile or SCIM resource config maps onto.
 * A resource the plan writes counts by its planned version, a resource it deletes does not count,
 * and any other counts by the workspace's record. When the run spans several configs, call it
 * after deletes that another config in the run still claims are dropped and deletes of renamed
 * applications are scheduled.
 * @param params - The run's plans, its command, and the workspace they apply to
 */
export async function assertResourcesNotInUse(
  params: AssertResourcesNotInUseParams,
): Promise<void> {
  const { deployments, command, protection, client, workspaceId } = params;
  const deletedRefs = deployments.flatMap((plan) =>
    (Object.keys(CHECKED_RESOURCES) as InUseCheckedResourceType[]).flatMap((resourceType) =>
      (
        CHECKED_RESOURCES[resourceType].deletedRefs?.(plan) ?? plannedDeleteRefs(plan, resourceType)
      ).map((ref): ResourceRef => ({ ...ref, resourceType })),
    ),
  );
  if (deletedRefs.length === 0) return;
  const deleted = new Set(deletedRefs.map(refKey));
  const deletedTypes = new Set(deletedRefs.map(({ resourceType }) => resourceType));
  const deletesSecret = deletedTypes.has("secret.secret") || deletedTypes.has("idp.client");
  const workspaceUsesParams = { deployments, client, workspaceId };
  const [executors, resolvers, idpConfigs, scimConfigs, authTableUsers, otlpExporters] =
    await Promise.all([
      executorUses({
        ...workspaceUsesParams,
        readTargets:
          deletesSecret || EXECUTOR_TARGET_RESOURCE_TYPES.some((type) => deletedTypes.has(type)),
      }),
      deletedTypes.has("auth.machine_user") ? resolverUses(workspaceUsesParams) : [],
      deletesSecret ? idpConfigUses(workspaceUsesParams) : [],
      deletesSecret ? scimConfigUses(workspaceUsesParams) : [],
      deletedTypes.has("tailordb.type") ? authTableUses(workspaceUsesParams) : [],
      deletesSecret ? otlpExporterUses(workspaceUsesParams) : [],
    ]);
  const namedUses = [
    ...applicationUses(deployments),
    ...executors,
    ...resolvers,
    ...aiGatewayUses(deployments),
    ...idpConfigs,
    ...scimConfigs,
    ...authTableUsers,
    ...otlpExporters,
  ];
  const allUses = [
    ...namedUses,
    ...idpClientUses(
      namedUses,
      deletedRefs.filter(({ resourceType }) => resourceType === "idp.client"),
    ),
  ];
  const uses = [
    ...new Map(
      allUses.filter((use) => deleted.has(refKey(use))).map((use) => [describeUse(use), use]),
    ).values(),
  ];
  if (uses.length === 0) return;
  throw CLIError({
    code: "SERVICE_IN_USE",
    message: uses.map(describeUse).join("\n"),
    suggestion: inUseSuggestion(uses, command, protection),
    context: { uses },
  });
}
