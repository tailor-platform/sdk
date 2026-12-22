import { type MessageInitShape } from "@bufbuild/protobuf";
import {
  type CreateExecutorExecutorRequestSchema,
  type DeleteExecutorExecutorRequestSchema,
  type UpdateExecutorExecutorRequestSchema,
} from "@tailor-platform/tailor-proto/executor_pb";
import {
  type ExecutorExecutorSchema,
  type ExecutorTargetConfigSchema,
  ExecutorTargetType,
  type ExecutorTargetWebhookHeaderSchema,
  type ExecutorTriggerConfigSchema,
  type ExecutorTriggerEventConfigSchema,
  ExecutorTriggerType,
} from "@tailor-platform/tailor-proto/executor_resource_pb";
import { type OperatorClient } from "#/cli/shared/client";
import { buildExecutorArgsExpr } from "#/cli/shared/runtime-exprs";
import { stringifyFunction } from "#/parser/service/tailordb/index";
import { assertDefined } from "#/utils/assert";
import { normalizeAuthInvoker } from "./auth-invoker";
import { createChangeSet, type ChangeSet } from "./change-set";
import { areNormalizedEqual, normalizeProtoConfig } from "./compare";
import { executorFunctionName } from "./function-registry";
import {
  formatChangeEntriesWithFunctionRegistry,
  type GroupedDisplayEntry,
  type RelatedFunctionRegistryChanges,
} from "./grouped-display";
import { buildMetaRequest, hasMatchingSdkVersion, resourceTrn } from "./label";
import {
  fetchExistingResourcesWithLabels,
  trackDesiredResourceOwnership,
  trackRemainingResourceOwner,
} from "./owned-resource";
import type { ApplyPhase, PlanContext } from "#/cli/commands/deploy/types";
import type { Application } from "#/cli/services/application";
import type { Executor } from "#/types/executor.generated";
import type { OwnerConflict, UnmanagedResource } from "./confirm";
import type { SetMetadataRequestSchema } from "@tailor-platform/tailor-proto/metadata_pb";

/**
 * Apply executor-related changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned executor changes
 * @param phase - Apply phase (defaults to "create-update")
 * @returns Promise that resolves when executors are applied
 */
export async function applyExecutor(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planExecutor>>,
  phase: Extract<ApplyPhase, "create-update" | "delete"> = "create-update",
) {
  const { changeSet } = result;
  if (phase === "create-update") {
    // Executors
    await Promise.all([
      ...changeSet.creates.map(async (create) => {
        await client.createExecutorExecutor(create.request);
        await client.setMetadata(create.metaRequest);
      }),
      ...changeSet.updates.map(async (update) => {
        await client.updateExecutorExecutor(update.request);
        await client.setMetadata(update.metaRequest);
      }),
    ]);
  } else {
    // Delete in reverse order of dependencies
    // Executors
    await Promise.all(changeSet.deletes.map((del) => client.deleteExecutorExecutor(del.request)));
  }
}

type CreateExecutor = {
  name: string;
  request: MessageInitShape<typeof CreateExecutorExecutorRequestSchema>;
  metaRequest: MessageInitShape<typeof SetMetadataRequestSchema>;
};

type UpdateExecutor = {
  name: string;
  request: MessageInitShape<typeof UpdateExecutorExecutorRequestSchema>;
  metaRequest: MessageInitShape<typeof SetMetadataRequestSchema>;
};

type DeleteExecutor = {
  name: string;
  request: MessageInitShape<typeof DeleteExecutorExecutorRequestSchema>;
};

/**
 * Plan executor-related changes based on current and desired state.
 * @param context - Planning context
 * @returns Planned changes
 */
export async function planExecutor(context: PlanContext) {
  const { client, workspaceId, application, forRemoval } = context;
  const changeSet = createChangeSet<CreateExecutor, UpdateExecutor, DeleteExecutor>("Executors");
  const conflicts: OwnerConflict[] = [];
  const unmanaged: UnmanagedResource[] = [];
  const resourceOwners = new Set<string>();

  const existingExecutors = await fetchExistingResourcesWithLabels({
    client,
    fetchPage: async (pageToken, pageSize) => {
      const { executors, nextPageToken } = await client.listExecutorExecutors({
        workspaceId,
        pageToken,
        pageSize,
      });
      return [executors, nextPageToken];
    },
    getName: (resource) => resource.name,
    getTrn: (name) => resourceTrn(workspaceId, "executor", name),
  });

  const executors = forRemoval ? {} : ((await application.executorService?.loadExecutors()) ?? {});
  for (const executor of Object.values(executors)) {
    const existing = existingExecutors[executor.name];
    const metaRequest = await buildMetaRequest({
      trn: resourceTrn(workspaceId, "executor", executor.name),
      appName: application.name,
      appId: application.id,
    });
    const desiredExecutor = protoExecutor(context, executor);
    if (existing) {
      const owned = trackDesiredResourceOwnership({
        labels: existing.allLabels,
        ownerLabel: existing.label,
        appName: application.name,
        appId: application.id,
        resourceType: "Executor",
        resourceName: executor.name,
        conflicts,
        unmanaged,
      });

      if (
        owned &&
        hasMatchingSdkVersion(existing.allLabels, metaRequest.labels) &&
        areExecutorsEqual(existing.resource, desiredExecutor)
      ) {
        changeSet.unchanged.push({ name: executor.name });
      } else {
        changeSet.updates.push({
          name: executor.name,
          request: {
            workspaceId,
            executor: desiredExecutor,
          },
          metaRequest,
        });
      }
      delete existingExecutors[executor.name];
    } else {
      changeSet.creates.push({
        name: executor.name,
        request: {
          workspaceId,
          executor: desiredExecutor,
        },
        metaRequest,
      });
    }
  }
  Object.entries(existingExecutors).forEach(([name]) => {
    const entry = existingExecutors[name];
    const label = entry?.label;
    const owned = trackRemainingResourceOwner({
      labels: entry?.allLabels,
      ownerLabel: label,
      appName: application.name,
      appId: application.id,
      resourceOwners,
    });
    if (owned) {
      changeSet.deletes.push({
        name,
        request: {
          workspaceId,
          name,
        },
      });
    }
  });

  return { changeSet, conflicts, unmanaged, resourceOwners };
}

type ExecutorDisplayEntry = GroupedDisplayEntry;

function isFunctionBackedExecutor(
  executor: MessageInitShape<typeof ExecutorExecutorSchema> | undefined,
) {
  return (
    executor?.targetType === ExecutorTargetType.FUNCTION ||
    executor?.targetType === ExecutorTargetType.JOB_FUNCTION
  );
}

/**
 * Build desired executor configs keyed by executor name from create/update changes.
 * @param changeSet - Executor create/update changes
 * @returns Executor configs keyed by name
 */
export function buildPlannedExecutorsByName(
  changeSet: Pick<ChangeSet<CreateExecutor, UpdateExecutor, DeleteExecutor>, "creates" | "updates">,
): Record<string, MessageInitShape<typeof ExecutorExecutorSchema> | undefined> {
  return Object.fromEntries(
    [...changeSet.creates, ...changeSet.updates].map((item) => [item.name, item.request.executor]),
  );
}

/**
 * Format executor changes for grouped dry-run display.
 * @param changeSet - Executor changes
 * @param executors - Desired executor configs keyed by name
 * @param functionRegistryExecutorChanges - Related function registry changes for executors
 * @returns Display entries for executor output
 */
export function formatExecutorChangeEntries(
  changeSet: Pick<
    ChangeSet<CreateExecutor, UpdateExecutor, DeleteExecutor>,
    "creates" | "updates" | "deletes" | "replaces"
  >,
  executors: Record<string, MessageInitShape<typeof ExecutorExecutorSchema> | undefined>,
  functionRegistryExecutorChanges?: RelatedFunctionRegistryChanges,
): ExecutorDisplayEntry[] {
  return formatChangeEntriesWithFunctionRegistry(
    "executor",
    changeSet,
    functionRegistryExecutorChanges,
    (item, action) => {
      if (action === "delete") {
        return [executorFunctionName(item.name)];
      }
      const executor = executors[item.name];
      return executor && isFunctionBackedExecutor(executor)
        ? [executorFunctionName(item.name)]
        : [];
    },
  );
}

function normalizeComparableExecutor(executor: MessageInitShape<typeof ExecutorExecutorSchema>) {
  const normalized = normalizeProtoConfig(executor);
  const webhookHeaders =
    normalized.targetConfig?.config?.case === "webhook"
      ? (normalized.targetConfig.config.value.headers ?? []).toSorted((left, right) =>
          (left.key ?? "").localeCompare(right.key ?? ""),
        )
      : undefined;
  const triggerConfig =
    normalized.triggerConfig?.config?.case === "incomingWebhook"
      ? {
          ...normalized.triggerConfig,
          config: {
            ...normalized.triggerConfig.config,
            value: {
              ...normalized.triggerConfig.config.value,
              // secret is server-managed, so omit it from comparison
              secret: undefined,
            },
          },
        }
      : normalized.triggerConfig?.config?.case === "event"
        ? {
            ...normalized.triggerConfig,
            config: {
              ...normalized.triggerConfig.config,
              value: {
                ...normalized.triggerConfig.config.value,
                // The platform fills this field in responses even though the SDK never sets it.
                eventType: undefined,
              },
            },
          }
        : normalized.triggerConfig;
  return {
    name: normalized.name,
    description: normalized.description ?? "",
    disabled: normalized.disabled ?? false,
    triggerType: normalized.triggerType,
    triggerConfig,
    targetType: normalized.targetType,
    targetConfig:
      normalized.targetConfig?.config?.case === "webhook"
        ? {
            ...normalized.targetConfig,
            config: {
              ...normalized.targetConfig.config,
              value: {
                ...normalized.targetConfig.config.value,
                headers: webhookHeaders,
              },
            },
          }
        : normalized.targetConfig?.config?.case === "function"
          ? {
              ...normalized.targetConfig,
              config: {
                ...normalized.targetConfig.config,
                value: {
                  ...normalized.targetConfig.config.value,
                  script: undefined,
                },
              },
            }
          : normalized.targetConfig,
  };
}

function areExecutorsEqual(
  existing: MessageInitShape<typeof ExecutorExecutorSchema>,
  desired: MessageInitShape<typeof ExecutorExecutorSchema>,
): boolean {
  const a = normalizeComparableExecutor(existing);
  const b = normalizeComparableExecutor(desired);
  const eq = areNormalizedEqual(a, b);
  if (!eq) {
    const rep = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
    const ja = JSON.parse(JSON.stringify(a, rep)) as Record<string, unknown>;
    const jb = JSON.parse(JSON.stringify(b, rep)) as Record<string, unknown>;
    for (const k of new Set([...Object.keys(ja), ...Object.keys(jb)])) {
      if (JSON.stringify(ja[k]) !== JSON.stringify(jb[k])) {
        console.error(`DRIFT ${String(a.name)} ${k}\n  existing=${JSON.stringify(ja[k])?.slice(0, 700)}\n  desired=${JSON.stringify(jb[k])?.slice(0, 700)}`);
      }
    }
  }
  return eq;
}

/**
 * Resolve a resource's namespace from same-run peer configs, throwing when the
 * name is claimed by more than one namespace in the deploy run.
 * @param sameRunNamespaces - Namespaces keyed by resource name across the deploy run
 * @param resourceName - Resource name to resolve
 * @param resourceLabel - Resource label used in error messages
 * @returns The owning namespace, or undefined when the name is unknown
 */
export function resolveSameRunNamespace(
  sameRunNamespaces: ReadonlyMap<string, string | undefined> | undefined,
  resourceName: string,
  resourceLabel: string,
): string | undefined {
  if (!sameRunNamespaces?.has(resourceName)) {
    return undefined;
  }
  const namespace = sameRunNamespaces.get(resourceName);
  if (!namespace) {
    throw new Error(
      `${resourceLabel} "${resourceName}" is defined in multiple namespaces in this deploy run. ` +
        `Move the trigger to the application that owns it or use unique names.`,
    );
  }
  return namespace;
}

/**
 * Find the local TailorDB namespace that declares the given type.
 * @param application - Loaded application
 * @param typeName - TailorDB type name to look up
 * @returns The declaring namespace, or undefined when no local service has it
 */
export function findTailorDBNamespace(
  application: Readonly<Application>,
  typeName: string,
): string | undefined {
  return application.tailorDBServices.find((service) => Object.hasOwn(service.types, typeName))
    ?.namespace;
}

/**
 * Find the local resolver namespace that declares the given resolver.
 * @param application - Loaded application
 * @param resolverName - Resolver name to look up
 * @returns The declaring namespace, or undefined when no local service has it
 */
export function findResolverNamespace(
  application: Readonly<Application>,
  resolverName: string,
): string | undefined {
  return application.resolverServices.find((service) =>
    Object.values(service.resolvers).some((resolver) => resolver.name === resolverName),
  )?.namespace;
}

function resolveNamespace(params: {
  resourceLabel: string;
  resourceName: string;
  localNamespaces: ReadonlyArray<string>;
  findLocalNamespace: () => string | undefined;
  sameRunNamespaces?: ReadonlyMap<string, string | undefined>;
}): string {
  const { resourceLabel, resourceName, localNamespaces, findLocalNamespace, sameRunNamespaces } =
    params;
  const localNamespace = findLocalNamespace();
  if (localNamespace !== undefined) {
    return localNamespace;
  }
  const sameRunNamespace = resolveSameRunNamespace(sameRunNamespaces, resourceName, resourceLabel);
  if (sameRunNamespace !== undefined) {
    return sameRunNamespace;
  }
  const sameRunAvailableNamespaces = sameRunNamespaces
    ? [...new Set([...sameRunNamespaces.values()].filter((value) => value !== undefined))]
    : [];
  const availableNamespaces = [...localNamespaces, ...sameRunAvailableNamespaces];
  throw new Error(
    `${resourceLabel} "${resourceName}" not found in any namespace. Available namespaces: ${availableNamespaces.join(", ")}`,
  );
}

function resolveTailorDBNamespace(
  application: Readonly<Application>,
  typeName: string,
  sameRunNamespaces?: ReadonlyMap<string, string | undefined>,
): string {
  return resolveNamespace({
    resourceLabel: "TailorDB type",
    resourceName: typeName,
    localNamespaces: application.tailorDBServices.map((service) => service.namespace),
    findLocalNamespace: () => findTailorDBNamespace(application, typeName),
    sameRunNamespaces,
  });
}

function resolveResolverNamespace(
  application: Readonly<Application>,
  resolverName: string,
  sameRunNamespaces?: ReadonlyMap<string, string | undefined>,
): string {
  return resolveNamespace({
    resourceLabel: "Resolver",
    resourceName: resolverName,
    localNamespaces: application.resolverServices.map((service) => service.namespace),
    findLocalNamespace: () => findResolverNamespace(application, resolverName),
    sameRunNamespaces,
  });
}

/**
 * Collect IdP names declared by the application, including external IdP
 * subgraphs.
 * @param application - Loaded application
 * @returns IdP names visible from the application config
 */
export function collectApplicationIdpNames(
  application: Readonly<Application>,
): ReadonlySet<string> {
  const names = new Set(application.idpServices.map((idp) => idp.name));
  for (const subgraph of application.subgraphs) {
    if (subgraph.Type === "idp") {
      names.add(subgraph.Name);
    }
  }
  return names;
}

function resolveIdpNamespace(
  application: Readonly<Application>,
  executorName: string,
  idpName: string | undefined,
  sameRunIdpNames?: ReadonlySet<string>,
): string {
  const localIdpNames = collectApplicationIdpNames(application);
  if (idpName !== undefined) {
    const candidateNames = sameRunIdpNames ?? localIdpNames;
    if (!candidateNames.has(idpName)) {
      const available = [...candidateNames].join(", ");
      throw new Error(
        `Executor "${executorName}" specifies IdP "${idpName}" in its idpUser trigger, ` +
          `but no IdP with that name is configured. Available IdPs: ${available}`,
      );
    }
    return idpName;
  }
  if (localIdpNames.size === 0) {
    throw new Error(`Executor "${executorName}" uses an idpUser trigger but no IdP is configured.`);
  }
  if (localIdpNames.size > 1) {
    const available = [...localIdpNames].join(", ");
    throw new Error(
      `Executor "${executorName}" uses an idpUser trigger but the project defines multiple IdPs ` +
        `(${available}). Specify which IdP to subscribe to via the trigger's "idp" option.`,
    );
  }
  return assertDefined([...localIdpNames][0], "idp service missing");
}

function resolveAuthNamespace(application: Readonly<Application>): string {
  const authNamespace = application.authService?.config.name ?? application.config.auth?.name;
  if (!authNamespace) {
    throw new Error("No Auth service configured");
  }
  return authNamespace;
}

function protoExecutor(
  context: PlanContext,
  executor: Executor,
): MessageInitShape<typeof ExecutorExecutorSchema> {
  const { application } = context;
  const appName = application.name;
  const env = application.env;
  const trigger = executor.trigger;
  let triggerType: ExecutorTriggerType;
  let triggerConfig: MessageInitShape<typeof ExecutorTriggerConfigSchema>;

  const argsExpr = buildExecutorArgsExpr(trigger.kind, env);

  function typedEventTrigger(
    typedConfig: MessageInitShape<typeof ExecutorTriggerEventConfigSchema>["typedConfig"],
  ): MessageInitShape<typeof ExecutorTriggerConfigSchema> {
    return { config: { case: "event", value: { typedConfig } } };
  }

  switch (trigger.kind) {
    case "schedule":
      triggerType = ExecutorTriggerType.SCHEDULE;
      triggerConfig = {
        config: {
          case: "schedule",
          value: {
            timezone: trigger.timezone,
            frequency: trigger.cron,
          },
        },
      };
      break;
    case "tailordb":
      triggerType = ExecutorTriggerType.EVENT;
      triggerConfig = typedEventTrigger({
        case: "tailordb",
        value: {
          eventTypes: trigger.events,
          namespaceName: resolveTailorDBNamespace(
            application,
            trigger.typeName,
            context.tailorDBTypeNamespaces,
          ),
          typeName: trigger.typeName,
          ...(trigger.condition
            ? { condition: { expr: `(${stringifyFunction(trigger.condition)})(${argsExpr})` } }
            : {}),
        },
      });
      break;
    case "resolverExecuted":
      triggerType = ExecutorTriggerType.EVENT;
      triggerConfig = typedEventTrigger({
        case: "pipeline",
        value: {
          eventTypes: ["pipeline.resolver.executed"],
          namespaceName: resolveResolverNamespace(
            application,
            trigger.resolverName,
            context.resolverNamespaces,
          ),
          resolverName: trigger.resolverName,
          ...(trigger.condition
            ? { condition: { expr: `(${stringifyFunction(trigger.condition)})(${argsExpr})` } }
            : {}),
        },
      });
      break;
    case "incomingWebhook":
      triggerType = ExecutorTriggerType.INCOMING_WEBHOOK;
      triggerConfig = {
        config: {
          case: "incomingWebhook",
          value: trigger.response
            ? {
                response: {
                  ...(trigger.response.body
                    ? {
                        body: {
                          expr: `(${stringifyFunction(trigger.response.body)})(${argsExpr})`,
                        },
                      }
                    : {}),
                  ...(trigger.response.statusCode != null
                    ? { statusCode: trigger.response.statusCode }
                    : {}),
                },
              }
            : {},
        },
      };
      break;
    case "idpUser":
      triggerType = ExecutorTriggerType.EVENT;
      triggerConfig = typedEventTrigger({
        case: "idp",
        value: {
          eventTypes: trigger.events,
          namespaceName: resolveIdpNamespace(
            application,
            executor.name,
            trigger.idp,
            context.idpNames,
          ),
        },
      });
      break;
    case "authAccessToken":
      triggerType = ExecutorTriggerType.EVENT;
      triggerConfig = typedEventTrigger({
        case: "auth",
        value: {
          eventTypes: trigger.events,
          namespaceName: resolveAuthNamespace(application),
        },
      });
      break;
    case "workflowExecution":
    case "workflowJobExecution":
      triggerType = ExecutorTriggerType.EVENT;
      triggerConfig = typedEventTrigger({
        case: "workflow",
        value: {
          eventTypes: trigger.events,
          workflowName: trigger.workflowName,
          ...(trigger.condition
            ? { condition: { expr: `(${stringifyFunction(trigger.condition)})(${argsExpr})` } }
            : {}),
        },
      });
      break;
    default:
      throw new Error(`Unknown trigger: ${trigger satisfies never}`);
  }

  const target = executor.operation;
  let targetType: ExecutorTargetType;
  let targetConfig: MessageInitShape<typeof ExecutorTargetConfigSchema>;

  const authNamespace = application.authService?.config.name;
  const invokerContext = `Executor "${executor.name}"`;

  switch (target.kind) {
    case "webhook": {
      targetType = ExecutorTargetType.WEBHOOK;
      targetConfig = {
        config: {
          case: "webhook",
          value: {
            url: {
              expr: `(${stringifyFunction(target.url)})(${argsExpr})`,
            },
            headers: target.headers
              ? Object.entries(target.headers).map(([key, v]) => {
                  let value: MessageInitShape<typeof ExecutorTargetWebhookHeaderSchema>["value"];
                  if (typeof v === "string") {
                    value = {
                      case: "rawValue",
                      value: v,
                    };
                  } else {
                    value = {
                      case: "secretValue",
                      value: {
                        vaultName: v.vault,
                        secretKey: v.key,
                      },
                    };
                  }
                  return { key, value };
                })
              : undefined,
            body: target.requestBody
              ? {
                  expr: `(${stringifyFunction(target.requestBody)})(${argsExpr})`,
                }
              : undefined,
          },
        },
      };
      break;
    }
    case "graphql": {
      targetType = ExecutorTargetType.TAILOR_GRAPHQL;
      targetConfig = {
        config: {
          case: "tailorGraphql",
          value: {
            appName: target.appName ?? appName,
            query: target.query,
            variables: target.variables
              ? {
                  expr: `(${stringifyFunction(target.variables)})(${argsExpr})`,
                }
              : undefined,
            invoker: normalizeAuthInvoker(target.authInvoker, authNamespace, invokerContext),
          },
        },
      };
      break;
    }
    case "function":
    case "jobFunction": {
      if (target.kind === "function") {
        targetType = ExecutorTargetType.FUNCTION;
      } else {
        targetType = ExecutorTargetType.JOB_FUNCTION;
      }

      targetConfig = {
        config: {
          case: "function",
          value: {
            name: "operation",
            scriptRef: executorFunctionName(executor.name),
            variables: {
              expr: argsExpr,
            },
            invoker: normalizeAuthInvoker(target.authInvoker, authNamespace, invokerContext),
          },
        },
      };
      break;
    }
    case "workflow": {
      targetType = ExecutorTargetType.WORKFLOW;
      targetConfig = {
        config: {
          case: "workflow",
          value: {
            workflowName: target.workflowName,
            variables: target.args
              ? typeof target.args === "function"
                ? { expr: `(${stringifyFunction(target.args)})(${argsExpr})` }
                : { expr: JSON.stringify(target.args) }
              : undefined,
            invoker: normalizeAuthInvoker(target.authInvoker, authNamespace, invokerContext),
          },
        },
      };
      break;
    }
    default:
      throw new Error(`Unknown target: ${target satisfies never}`);
  }

  return {
    name: executor.name,
    description: executor.description,
    disabled: executor.disabled,
    triggerType,
    triggerConfig,
    targetType,
    targetConfig,
  };
}
