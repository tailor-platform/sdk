import { type MessageInitShape } from "@bufbuild/protobuf";
import {
  type CreatePipelineResolverRequestSchema,
  type CreatePipelineServiceRequestSchema,
  type DeletePipelineResolverRequestSchema,
  type DeletePipelineServiceRequestSchema,
  UpdatePipelineResolverRequestSchema,
  UpdatePipelineServiceRequestSchema,
} from "@tailor-platform/tailor-proto/pipeline_pb";
import {
  type PipelineResolver_FieldSchema,
  PipelineResolver_OperationType,
  type PipelineResolver_PipelineSchema,
  type PipelineResolver_TypeSchema,
  type PipelineResolverSchema,
} from "@tailor-platform/tailor-proto/pipeline_resource_pb";
import * as inflection from "inflection";
import { buildResolverOperationHookExpr } from "#/cli/bundler/runtime-exprs";
import { fetchAllTolerant, type OperatorClient } from "#/cli/platform/client";
import { type ResolverService } from "#/cli/services/resolver/service";
import { type ApplicationEnv } from "#/cli/services/static-website-urls";
import {
  assertNoPublishEventsConflict,
  namespacedNames,
  type NamespacedNames,
  publishEventsConflict,
  resolvePublishEvents,
  subscribesToEvents,
} from "#/cli/tailordb/publish-events";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import { namesSharedAcrossNamespaces } from "#/utils/tailordb-type-names";
import { createChangeSet, type ChangeSet } from "./change-set";
import { defineRequestComparison, isRequestUnchanged } from "./compare";
import { applicationsListing } from "./deploy-application";
import { localResolverTriggerNamespace } from "./executor";
import { resolverFunctionName } from "./function-registry";
import {
  formatChangeEntriesWithFunctionRegistry,
  type GroupedDisplayEntry,
  type RelatedFunctionRegistryChanges,
} from "./grouped-display";
import { type InvokerScope, normalizeInvoker, planInvokerScope } from "./invoker";
import { diffKeyed, labeledResourceChecks } from "./keyed-diff";
import {
  addDependencyRecords,
  buildMetaRequest,
  type DependentAppsByResource,
  type DeployOwner,
  eventSourceKey,
  type MetadataLabelWrite,
  resolverTrn,
  resourceTrn,
  type WithLabel,
  writeLabelRefreshes,
  writeMetadataLabels,
} from "./label";
import { createOwnershipTracker, fetchExistingResourcesWithLabels } from "./owned-resource";
import type { ApplyPhase, PlanContext } from "#/cli/deploy/types";
import type { Executor } from "#/types/executor.generated";
import type { TailorField } from "#/types/field.generated";
import type { Resolver } from "#/types/resolver.generated";
import type { ListingApplication } from "./deploy-application";

type ExistingPipelineServices = WithLabel<
  Awaited<ReturnType<OperatorClient["listPipelineServices"]>>["pipelineServices"][number]
>;
type ExistingPipelineResolverSummary = Awaited<
  ReturnType<OperatorClient["listPipelineResolvers"]>
>["pipelineResolvers"][number];
type ExistingPipelineResolverDetail = Awaited<
  ReturnType<OperatorClient["getPipelineResolver"]>
>["pipelineResolver"];
/** Per-namespace fetch results a replan reuses instead of re-querying the platform. */
interface PreviousPipelineNamespaceResolvers {
  existingResolvers: ReadonlyArray<ExistingPipelineResolverSummary>;
  /** Full detail per resolver name, populated only for resolvers matched during the original diff. */
  existingResolverDetails: ReadonlyMap<string, ExistingPipelineResolverDetail>;
}
type PreviousPipelineResolvers = ReadonlyMap<string, PreviousPipelineNamespaceResolvers>;

// Scalar type mapping for field type conversion
const SCALAR_TYPE_MAP = {
  uuid: { kind: "ScalarType", name: "ID" },
  string: { kind: "ScalarType", name: "String" },
  integer: { kind: "ScalarType", name: "Int" },
  float: { kind: "ScalarType", name: "Float" },
  decimal: { kind: "CustomScalarType", name: "Decimal" },
  boolean: { kind: "ScalarType", name: "Boolean" },
  date: { kind: "CustomScalarType", name: "Date" },
  datetime: { kind: "CustomScalarType", name: "DateTime" },
  time: { kind: "CustomScalarType", name: "Time" },
} as const satisfies Record<
  Exclude<TailorField["type"], "enum" | "nested">,
  { kind: "ScalarType" | "CustomScalarType"; name: string }
>;

/**
 * Apply resolver pipeline changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned pipeline changes
 * @param phase - Apply phase
 * @returns Promise that resolves when pipeline changes are applied
 */
export async function applyPipeline(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planPipeline>>,
  phase: Exclude<ApplyPhase, "delete"> = "create-update",
) {
  const { changeSet } = result;
  if (phase === "create-update") {
    // Services
    await Promise.all([
      ...changeSet.service.creates.map(async (create) => {
        await client.createPipelineService(create.request);
        await writeMetadataLabels(client, create.metaRequest);
      }),
      ...changeSet.service.updates.map(async (update) => {
        await client.updatePipelineService(update.request);
        await writeMetadataLabels(client, update.metaRequest);
      }),
      ...writeLabelRefreshes(client, changeSet.service.unchanged),
    ]);

    // Resolvers. An unchanged resolver still gets its labels written, because its
    // dependency records can change while its definition does not.
    await Promise.all([
      ...changeSet.resolver.creates.map(async (create) => {
        await client.createPipelineResolver(create.request);
        await writeMetadataLabels(client, create.metaRequest);
      }),
      ...changeSet.resolver.updates.map(async (update) => {
        await client.updatePipelineResolver(update.request);
        await writeMetadataLabels(client, update.metaRequest);
      }),
      ...changeSet.resolver.unchanged.flatMap((entry) =>
        entry.metaRequest ? [writeMetadataLabels(client, entry.metaRequest)] : [],
      ),
    ]);
  } else if (phase === "delete-resources") {
    // Delete in reverse order of dependencies
    // Resolvers
    await Promise.all(
      changeSet.resolver.deletes.map((del) => client.deletePipelineResolver(del.request)),
    );
  } else {
    // Services only
    await Promise.all(
      changeSet.service.deletes.map((del) => client.deletePipelineService(del.request)),
    );
  }
}

/**
 * Plan pipeline (service and resolver) changes based on current and desired state.
 * @param context - Planning context
 * @param previous - A prior call's fetched existing services/resolvers, reused instead of
 *   re-querying the platform (the remote pipeline state cannot have changed between a
 *   deploy's first plan and its conditional rebuild's replan; only `env` does, and in this plan it
 *   only affects each resolver's desired `operationHook`, not what's fetched here)
 * @param previous.existingServices - The prior call's fetched pipeline services
 * @param previous.existingResolvers - The prior call's fetched resolvers, keyed by namespace
 * @returns Planned changes
 */
export async function planPipeline(
  context: PlanContext,
  previous?: {
    existingServices?: ExistingPipelineServices | undefined;
    existingResolvers?: PreviousPipelineResolvers | undefined;
  },
) {
  const { client, workspaceId, application, forRemoval, forceApplyAll = false } = context;
  const pipelines: Readonly<ResolverService>[] = [];
  if (!forRemoval) {
    for (const pipeline of application.resolverServices) {
      await pipeline.loadResolvers();
      pipelines.push(pipeline);
    }
  }
  const executors = forRemoval
    ? []
    : Object.values((await application.executorService?.loadExecutors()) ?? {});

  const {
    changeSet: serviceChangeSet,
    conflicts,
    unmanaged,
    takeovers,
    kept,
    resourceOwners,
    existingServices,
  } = await planServices(
    client,
    workspaceId,
    context.owner,
    context.applications,
    pipelines,
    previous?.existingServices,
  );
  const deletedServices = serviceChangeSet.deletes.map((del) => del.name);
  const invokerScope = await planInvokerScope(
    context,
    pipelines.flatMap((pipeline) =>
      Object.values(pipeline.resolvers).map((resolver) => resolver.invoker),
    ),
  );
  const { changeSet: resolverChangeSet, existingResolversByNamespace } = await planResolvers(
    client,
    workspaceId,
    pipelines,
    executors,
    context.executorUsedResolvers ?? namespacedNames([]),
    deletedServices,
    (namespace) => ({ ...application.env, ...context.envOverrides?.resolver[namespace] }),
    invokerScope,
    forceApplyAll,
    {
      owner: context.owner,
      dependentApps: context.dependentApps,
      runAppIds: context.runAppIds,
    },
    previous?.existingResolvers,
  );

  return {
    changeSet: {
      service: serviceChangeSet,
      resolver: resolverChangeSet,
    },
    conflicts,
    unmanaged,
    takeovers,
    kept,
    resourceOwners,
    existingServices,
    existingResolvers: existingResolversByNamespace,
  };
}

type CreateService = {
  name: string;
  request: MessageInitShape<typeof CreatePipelineServiceRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

type UpdateService = {
  name: string;
  request: MessageInitShape<typeof UpdatePipelineServiceRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

type DeleteService = {
  name: string;
  request: MessageInitShape<typeof DeletePipelineServiceRequestSchema>;
};

type DesiredService = {
  name: string;
  request: MessageInitShape<typeof CreatePipelineServiceRequestSchema> &
    MessageInitShape<typeof UpdatePipelineServiceRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

const pipelineServiceComparison = defineRequestComparison({
  schema: UpdatePipelineServiceRequestSchema,
  // The SDK never sends `commonSdl`.
  excluded: ["workspaceId", "namespaceName", "commonSdl"],
});

async function planServices(
  client: OperatorClient,
  workspaceId: string,
  owner: DeployOwner,
  applications: ReadonlyArray<ListingApplication>,
  pipelines: ReadonlyArray<Readonly<ResolverService>>,
  previousExisting?: ExistingPipelineServices,
) {
  const changeSet = createChangeSet<CreateService, UpdateService, DeleteService>(
    "Pipeline services",
  );
  const ownership = createOwnershipTracker(owner);

  const fetchedServices =
    previousExisting ??
    (await fetchExistingResourcesWithLabels({
      client,
      fetchPage: async (pageToken, maxPageSize) => {
        const { pipelineServices, nextPageToken } = await client.listPipelineServices({
          workspaceId,
          pageToken,
          pageSize: maxPageSize,
        });
        return [pipelineServices, nextPageToken];
      },
      getName: (resource) => resource.namespace?.name,
      getTrn: (name) => resourceTrn(workspaceId, "pipeline", name),
    }));
  const desired: DesiredService[] = [];
  for (const pipeline of pipelines) {
    desired.push({
      name: pipeline.namespace,
      request: { workspaceId, namespaceName: pipeline.namespace },
      metaRequest: await buildMetaRequest({
        trn: resourceTrn(workspaceId, "pipeline", pipeline.namespace),
        owner,
        onApps: applicationsListing(applications, "pipeline", pipeline.namespace),
      }),
    });
  }

  await diffKeyed({
    changeSet,
    desired,
    existing: Object.entries(fetchedServices),
    keyOf: (service) => service.name,
    ...labeledResourceChecks(ownership, "pipeline.service"),
    isConfigUnchanged: (service, existing) =>
      isRequestUnchanged(pipelineServiceComparison, service.request, existing.resource),
    create: ({ name, request, metaRequest }) => ({ name, request, metaRequest }),
    update: ({ name, request, metaRequest }) => ({ name, request, metaRequest }),
    unchanged: ({ name }) => ({ name }),
    delete: (namespaceName) => ({ name: namespaceName, request: { workspaceId, namespaceName } }),
  });

  return { changeSet, ...ownership.result, existingServices: fetchedServices };
}

type CreateResolver = {
  name: string;
  request: MessageInitShape<typeof CreatePipelineResolverRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

type UpdateResolver = {
  name: string;
  request: MessageInitShape<typeof UpdatePipelineResolverRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

/**
 * A resolver whose definition is unchanged but whose dependency records are not.
 * The plan shows it as unchanged; apply still writes its labels.
 */
type UnchangedResolver = {
  name: string;
  request: { namespaceName: string };
  metaRequest?: MetadataLabelWrite | undefined;
};

type DeleteResolver = {
  name: string;
  request: MessageInitShape<typeof DeletePipelineResolverRequestSchema>;
};

type DesiredResolver = {
  name: string;
  request: MessageInitShape<typeof CreatePipelineResolverRequestSchema> &
    MessageInitShape<typeof UpdatePipelineResolverRequestSchema>;
  metaRequest: MetadataLabelWrite;
};

const pipelineResolverComparison = defineRequestComparison({
  schema: UpdatePipelineResolverRequestSchema,
  excluded: ["workspaceId", "namespaceName"],
});

/** What planResolvers needs to record dependencies on each resolver. */
type ResolverRecordInputs = {
  owner: DeployOwner;
  dependentApps?: DependentAppsByResource | undefined;
  runAppIds?: ReadonlySet<string> | undefined;
};

async function planResolvers(
  client: OperatorClient,
  workspaceId: string,
  pipelines: ReadonlyArray<Readonly<ResolverService>>,
  executors: ReadonlyArray<Executor>,
  initialExecutorUsedResolvers: NamespacedNames,
  deletedServices: ReadonlyArray<string>,
  envOf: (namespace: string) => ApplicationEnv,
  invokerScope: InvokerScope,
  forceApplyAll = false,
  records: ResolverRecordInputs,
  previousExisting?: PreviousPipelineResolvers,
) {
  const changeSet = createChangeSet<
    CreateResolver,
    UpdateResolver,
    DeleteResolver,
    never,
    UnchangedResolver
  >("Pipeline resolvers");
  const { owner, dependentApps, runAppIds } = records;

  type ResolverMetaInput = { name: string; publishEvents?: boolean | undefined };

  /**
   * Build one resolver's metadata write, carrying the dependency records that
   * belong to it. The resolver is what publishes, so the record lives there.
   * @param namespace - Namespace holding the resolver
   * @param resolver - Resolver being planned
   * @returns The resolver's metadata write
   */
  const resolverMetaRequest = async (namespace: string, resolver: ResolverMetaInput) => {
    const trn = resolverTrn(workspaceId, namespace, resolver.name);
    return addDependencyRecords(await buildMetaRequest({ trn, owner }), {
      owner,
      key: eventSourceKey.resolver(namespace, resolver.name),
      dependentApps,
      runAppIds,
      pinned: resolver.publishEvents !== undefined,
    });
  };

  const fetchResolvers = (namespaceName: string) => {
    const cached = previousExisting?.get(namespaceName);
    if (cached) {
      return Promise.resolve(cached.existingResolvers);
    }
    return fetchAllTolerant(async (pageToken, maxPageSize) => {
      const { pipelineResolvers, nextPageToken } = await client.listPipelineResolvers({
        workspaceId,
        namespaceName,
        pageToken,
        pageSize: maxPageSize,
      });
      return [pipelineResolvers, nextPageToken];
    });
  };

  // Reused when a namespace's fetch is served from `previousExisting`, so this
  // replan's own return value can seed a further reuse the same way.
  const existingResolversByNamespace = new Map<string, PreviousPipelineNamespaceResolvers>();

  const executorUsedResolvers = namespacedNames([
    ...initialExecutorUsedResolvers.entries,
    ...executors.flatMap((executor) => {
      if (!subscribesToEvents(executor) || executor.trigger.kind !== "resolverExecuted") return [];
      const namespace = localResolverTriggerNamespace(
        { resolverServices: pipelines },
        executor.trigger,
      );
      return namespace === undefined ? [] : [{ namespace, name: executor.trigger.resolverName }];
    }),
  ]);

  // Reject a conflicting opt-out before any request, not partway through.
  const sharedResolverNames = namesSharedAcrossNamespaces(
    pipelines.map((pipeline) => Object.values(pipeline.resolvers).map((resolver) => resolver.name)),
  );
  for (const pipeline of pipelines) {
    for (const resolver of Object.values(pipeline.resolvers)) {
      assertNoPublishEventsConflict({
        explicit: resolver.publishEvents,
        subscribed: executorUsedResolvers.has(pipeline.namespace, resolver.name),
        conflict: publishEventsConflict.resolver(
          resolver.name,
          sharedResolverNames.has(resolver.name) ? pipeline.namespace : undefined,
        ),
      });
    }
  }

  const namespaces = [
    ...pipelines.map((pipeline) => ({
      namespaceName: pipeline.namespace,
      resolvers: Object.entries(pipeline.resolvers),
      deleted: false,
    })),
    ...deletedServices.map((namespaceName) => ({ namespaceName, resolvers: [], deleted: true })),
  ];
  for (const { namespaceName, resolvers, deleted } of namespaces) {
    const existingResolvers = await fetchResolvers(namespaceName);
    const cachedDetails = previousExisting?.get(namespaceName)?.existingResolverDetails;
    const existingResolverDetails = new Map<string, ExistingPipelineResolverDetail>();
    const existingNames = new Set(existingResolvers.map((resolver) => resolver.name));
    const desired: DesiredResolver[] = [];
    for (const [file, resolver] of resolvers) {
      if (existingNames.has(resolver.name)) {
        existingResolverDetails.set(
          resolver.name,
          cachedDetails?.has(resolver.name)
            ? cachedDetails.get(resolver.name)
            : (
                await client.getPipelineResolver({
                  workspaceId,
                  namespaceName,
                  resolverName: resolver.name,
                })
              ).pipelineResolver,
        );
      }
      desired.push({
        name: resolver.name,
        request: {
          workspaceId,
          namespaceName,
          pipelineResolver: processResolver(
            namespaceName,
            resolver,
            file,
            executorUsedResolvers,
            envOf(namespaceName),
            invokerScope,
          ),
        },
        metaRequest: await resolverMetaRequest(namespaceName, resolver),
      });
    }
    await diffKeyed({
      changeSet,
      desired,
      existing: existingResolvers.map((resolver) => [resolver.name, resolver] as const),
      keyOf: (resolver) => resolver.name,
      versionMatches: () => !forceApplyAll,
      isConfigUnchanged: (resolver) => {
        const detail = existingResolverDetails.get(resolver.name);
        return (
          !!detail &&
          isRequestUnchanged(pipelineResolverComparison, resolver.request, {
            pipelineResolver: detail,
          })
        );
      },
      create: ({ name, request, metaRequest }) => ({ name, request, metaRequest }),
      update: ({ name, request, metaRequest }) => ({ name, request, metaRequest }),
      // The definition matches, but the records may not, so the labels still go.
      unchanged: ({ name, metaRequest }) => ({ name, request: { namespaceName }, metaRequest }),
      delete: (resolverName) => ({
        name: resolverName,
        request: { workspaceId, namespaceName, resolverName },
      }),
    });
    existingResolversByNamespace.set(namespaceName, {
      existingResolvers,
      // No detail is ever fetched for a deleted namespace's resolvers, so carry
      // over whatever a prior call already cached instead of leaving this
      // namespace out of the returned cache entirely.
      existingResolverDetails: deleted ? (cachedDetails ?? new Map()) : existingResolverDetails,
    });
  }
  return { changeSet, existingResolversByNamespace };
}

type ResolverDisplayEntry = GroupedDisplayEntry;

/**
 * Format resolver changes for grouped dry-run display.
 * @param changeSet - Resolver changes
 * @param resolverFunctionChanges - Related function registry changes for resolvers
 * @returns Display entries for resolver output
 */
export function formatResolverChangeEntries(
  changeSet: Pick<
    ChangeSet<CreateResolver, UpdateResolver, DeleteResolver>,
    "creates" | "updates" | "deletes" | "replaces"
  >,
  resolverFunctionChanges?: RelatedFunctionRegistryChanges,
): ResolverDisplayEntry[] {
  return formatChangeEntriesWithFunctionRegistry(
    "resolver",
    changeSet,
    resolverFunctionChanges,
    (item) => {
      const namespace = item.request.namespaceName;
      return namespace ? [resolverFunctionName(namespace, item.name)] : [];
    },
    {
      getNamespace: (item) => item.request.namespaceName,
    },
  );
}

function processResolver(
  namespace: string,
  resolver: Resolver,
  file: string,
  executorUsedResolvers: NamespacedNames,
  env: ApplicationEnv,
  invokerScope: InvokerScope,
): MessageInitShape<typeof PipelineResolverSchema> {
  const pipelines: MessageInitShape<typeof PipelineResolver_PipelineSchema>[] = [
    omitUndefined({
      name: "body",
      operationName: "body",
      description: `${resolver.name} function body`,
      operationType: PipelineResolver_OperationType.FUNCTION,
      operationSourceRef: resolverFunctionName(namespace, resolver.name),
      operationHook: {
        expr: buildResolverOperationHookExpr(env),
      },
      postScript: `args.body`,
      invoker: normalizeInvoker(resolver.invoker, invokerScope, {
        kind: "resolver",
        name: resolver.name,
        file,
      }),
    }),
  ];

  const typeBaseName = inflection.camelize(resolver.name);

  // Build inputs
  const inputs: MessageInitShape<typeof PipelineResolver_FieldSchema>[] = resolver.input
    ? protoFields(resolver.input, `${typeBaseName}Input`, true)
    : [];

  // Build response
  const response: MessageInitShape<typeof PipelineResolver_FieldSchema> = assertDefined(
    protoFields({ "": resolver.output }, `${typeBaseName}Output`, false)[0],
    "resolver output field missing",
  );

  // Build description (combine resolver description and output description)
  const resolverDescription = resolver.description || `${resolver.name} resolver`;
  const outputDescription = resolver.output.metadata.description;
  const combinedDescription = outputDescription
    ? `${resolverDescription}\n\nReturns:\n${outputDescription}`
    : resolverDescription;

  const publishExecutionEvents = resolvePublishEvents({
    explicit: resolver.publishEvents,
    subscribed: executorUsedResolvers.has(namespace, resolver.name),
    conflict: publishEventsConflict.resolver(resolver.name),
  });

  return {
    authorization: "true==true",
    description: combinedDescription,
    inputs,
    name: resolver.name,
    operationType: resolver.operation,
    response,
    pipelines,
    publishExecutionEvents,
  };
}

function protoFields(
  fields: Record<string, TailorField>,
  baseName: string,
  isInput: boolean,
): MessageInitShape<typeof PipelineResolver_FieldSchema>[] {
  return Object.entries(fields).map(([fieldName, field]) => {
    let type: MessageInitShape<typeof PipelineResolver_TypeSchema>;
    const hasCreateHook = isInput && field.metadata.hooks?.create !== undefined;
    const required = hasCreateHook ? false : (field.metadata.required ?? true);

    if (field.type === "nested") {
      const typeName = field.metadata.typeName ?? `${baseName}${inflection.camelize(fieldName)}`;
      type = {
        kind: "UserDefined",
        name: typeName,
        description: field.metadata.description ?? "",
        required,
        fields: protoFields(field.fields, typeName, isInput),
      };
    } else if (field.type === "enum") {
      const typeName = field.metadata.typeName ?? `${baseName}${inflection.camelize(fieldName)}`;
      type = {
        kind: "EnumType",
        name: typeName,
        required,
        allowedValues: field.metadata.allowedValues,
      };
    } else {
      type = { ...SCALAR_TYPE_MAP[field.type], required };
    }

    return {
      name: fieldName,
      description: field.metadata.description,
      array: field.metadata.array ?? false,
      required,
      type,
    };
  });
}
