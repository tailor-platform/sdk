import * as path from "pathe";
import { CLIError, locatedCLIError } from "#/cli/errors/errors";
import { tailorDBNamespacesDefining } from "#/cli/services/tailordb/service";
import {
  eventSourceLabel,
  namespacedNames,
  publishEventsConflict,
  subscribesToEvents,
  type NamespacedNames,
} from "#/cli/tailordb/publish-events";
import { logger } from "#/cli/ui/logger";
import { configAuthNamespaces } from "./deploy-application";
import {
  authAccessTokenNamespace,
  collectConfigIdpNames,
  localResolverTriggerNamespace,
  localTailorDBTriggerNamespace,
  resolverNamespacesDefining,
} from "./executor";
import { applicationIdOf, dependedByAppLabelKey, eventSourceKey } from "./label";
import {
  collectVisibleIdpNames,
  collectVisibleResolverNamespaces,
  collectVisibleTailorDBTypeNamespaces,
  soleNamespace,
} from "./visible-resources";
import type { ApplicationSubgraph } from "#/cli/services/application";
import type { Executor } from "#/types/executor.generated";
import type { BuiltDeploymentTarget } from "./deployment-target";
import type { DependentAppsByResource, DeployDependencyReason } from "./label";
import type { ManagedResourceType } from "./managed-resource-type";
import type { NamespacesByName } from "./types";
import type { WorkflowEventSubscribers } from "./workflow";

type SubscribedIdpNameTrigger = { idp?: string | undefined };

/**
 * Resolve which IdP an `idpUser` trigger subscribes to. A trigger that omits the
 * `idp` option means the only configured IdP; when several exist the target is
 * ambiguous and the apply pipeline throws a clearer error for it later.
 * @param target - Target declaring the executor
 * @param trigger - The executor's `idpUser` trigger
 * @returns The subscribed IdP name, or undefined when ambiguous
 */
function subscribedIdpName(
  target: BuiltDeploymentTarget,
  trigger: SubscribedIdpNameTrigger,
): string | undefined {
  if (trigger.idp != null) {
    return trigger.idp;
  }
  const idps = collectConfigIdpNames(target);
  if (idps.size !== 1) {
    return undefined;
  }
  const [only] = idps;
  return only;
}

type SubscribedAuthNameTrigger = { auth?: string | undefined };

/**
 * Resolve which Auth service an `authAccessToken` trigger subscribes to. When the
 * trigger names none the config uses, or omits `auth` while the config uses several,
 * the executor's own planning reports it.
 * @param target - Target declaring the executor
 * @param trigger - The executor's `authAccessToken` trigger
 * @returns The subscribed Auth service name, or undefined when it does not resolve
 */
function subscribedAuthName(
  target: BuiltDeploymentTarget,
  trigger: SubscribedAuthNameTrigger,
): string | undefined {
  return authAccessTokenNamespace(configAuthNamespaces(target), trigger.auth);
}

/** What one executor's event trigger subscribes to, and who declares it. */
export type EventSubscription = {
  /** Target declaring the executor. */
  subscriber: BuiltDeploymentTarget;
  /** Name of the subscribing executor, for error messages. */
  executorName: string;
  /** Target declaring the subscribed resource. */
  owner: BuiltDeploymentTarget;
  /** The subscribed resource, named as error messages name it. */
  resource: string;
  /** Stable identity of the subscribed resource, keying its dependency records. */
  key: string | undefined;
  /** Namespace of a subscribed TailorDB table or resolver, when it resolves to one. */
  namespace: string | undefined;
  /**
   * Whether the owner declares the publishing option (`publishEvents`, or
   * `publishSessionEvents` on an Auth service) on the subscribed resource, which
   * pins the value and leaves nothing for a dependency record to protect.
   */
  pinned: boolean;
  /**
   * Whether the executor is disabled. A disabled executor never runs, so it needs
   * no events published — but its trigger is still deployed, so the subscription
   * is still resolved to validate the name and to keep the dependency record.
   */
  disabled: boolean;
  /** The executor's trigger, narrowed to a kind that names a publishing resource. */
  trigger: PublishingTrigger;
};

/**
 * Build the error for a subscription whose resource no config in the run declares.
 *
 * The advice differs by cause: a config that declares the resource as owned
 * elsewhere is missing its peer from `--config`, while one that declares nothing
 * external is naming a resource that does not exist.
 * @param executorName - Name of the subscribing executor
 * @param lookup - How the subscribed resource is found
 * @param subscriber - Deployment target declaring the executor
 * @returns Error message
 */
function missingOwnerMessage(
  executorName: string,
  lookup: EventSourceLookup,
  subscriber: BuiltDeploymentTarget,
): string {
  const subject = `Executor "${executorName}" subscribes to ${lookup.resource}, which no config in this deploy declares.`;
  const external = lookup.externalHint(subscriber);
  if (external) {
    return `${subject} This config declares ${external}, so add the config that owns it to \`configPath\` / \`--config\`.`;
  }
  if (
    lookup.trigger.kind === "workflowExecution" ||
    lookup.trigger.kind === "workflowJobExecution"
  ) {
    return (
      `${subject} A workflow has no "external" declaration, unlike a TailorDB namespace or resolver, so ` +
      `nothing in this config points at the one that owns it. Check the name, or add the config that ` +
      "declares the workflow to `configPath` / `--config`."
    );
  }
  return `${subject} This config declares nothing external that could hold it, so check the name.`;
}

/** An executor whose trigger subscribes to an event, and the file that defines it. */
type SubscribingExecutor = {
  name: string;
  file: string;
};

type UndeclaredNamespaceErrorParams = {
  kind: NamespaceKind;
  subscriber: BuiltDeploymentTarget;
  executor: SubscribingExecutor;
  /** Subscribed resource, named as error messages name it, e.g. `Resolver "createLead"`. */
  resource: string;
  /** Name of the TailorDB table or resolver. */
  resourceName: string;
  /** Namespace the trigger names, when it names one. */
  namedNamespace: string | undefined;
  /** The namespace the trigger names, or else the namespaces other configs define the resource in. */
  namespaces: readonly [string, ...string[]];
};

function undeclaredNamespaceError(params: UndeclaredNamespaceErrorParams): CLIError {
  const { kind, subscriber, executor, resource, resourceName, namedNamespace, namespaces } = params;
  const subject = `Executor "${executor.name}" subscribes to ${resource}`;
  const one = namespaces.length === 1;
  const message =
    namedNamespace === undefined
      ? `${subject}, which only ${describeNames(kind.label, namespaces)} ${one ? "defines" : "define"} in this deploy, and this config does not declare ${one ? "it" : "them"}.`
      : `${subject}, which this config does not declare.`;
  const configPath = path.relative(process.cwd(), subscriber.config.path);
  const entry = `\`"${namespaces[0]}": { external: true }\``;
  return locatedCLIError(
    { file: executor.file },
    {
      code: "DEPLOY_RESOURCE_NAMESPACE_UNDECLARED",
      message,
      suggestion: one
        ? `Add ${entry} under \`${kind.configKey}\` in ${configPath}.`
        : `Add the namespace to subscribe to under \`${kind.configKey}\` in ${configPath}, e.g. ${entry}.`,
      context: {
        executor: executor.name,
        resource: resourceName,
        namespaces: [...namespaces],
        configPath: subscriber.config.path,
        resourceType: kind.resourceType,
      },
    },
  );
}

/**
 * Resolve every event subscription in the run to the config that declares the
 * subscribed resource.
 *
 * Doing this once keeps the flags the planners resolve and the cross-config
 * dependencies recorded on the application in agreement — both are read off the
 * same list.
 * @param targets - Built deployment targets in the run
 * @returns One entry per executor whose trigger names a publishing resource
 */
export function collectEventSubscriptions(
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): EventSubscription[] {
  const subscriptions: EventSubscription[] = [];
  for (const subscriber of targets) {
    const executors = subscriber.application.executorService?.executors ?? {};
    const visibility = collectSubscriberVisibility(subscriber, targets);
    for (const [file, executor] of Object.entries(executors)) {
      const lookup = eventSourceLookup({ executor, subscriber, visibility, targets });
      if (!lookup) {
        continue;
      }
      const entry = {
        subscriber,
        executorName: executor.name,
        resource: lookup.resource,
        namespace: lookup.namespace,
        disabled: !subscribesToEvents(executor),
        trigger: lookup.trigger,
      };
      if (lookup.declaredBy(subscriber)) {
        subscriptions.push({
          ...entry,
          owner: subscriber,
          pinned: lookup.pinned(subscriber),
          key: lookup.keyIn(subscriber),
        });
        continue;
      }
      const peers = targets.filter(
        (target) => target.config.path !== subscriber.config.path && lookup.declaredBy(target),
      );
      const undeclared = lookup.undeclaredError?.(peers, { name: executor.name, file });
      if (undeclared) {
        throw undeclared;
      }
      const owners = lookup.narrowOwners(peers);
      // The subscriber sees the name in more than one namespace. Which one the
      // trigger means is reported when the executor's namespace is resolved.
      if (owners === "ambiguous") {
        continue;
      }
      const [owner] = owners;
      if (!owner && lookup.skipsMissingOwner) {
        logger.debug(
          `Executor "${executor.name}" subscribes to ${lookup.resource}, which no config in this deploy declares; its event publishing stays as it is.`,
        );
        continue;
      }
      if (!owner) {
        throw locatedCLIError(
          { file: file },
          {
            code: "EVENT_SUBSCRIPTION_OWNER_NOT_FOUND",
            message: missingOwnerMessage(executor.name, lookup, subscriber),
            context: { executor: executor.name },
          },
        );
      }
      subscriptions.push({
        ...entry,
        owner,
        pinned: lookup.pinned(owner),
        key: lookup.keyIn(owner),
      });
    }
  }
  return subscriptions;
}

/**
 * Key the resources this run subscribes to among the target's own.
 *
 * A resource with a subscriber that runs resolves to `true` from that subscriber
 * alone, so no absent config can change it. A disabled one resolves nothing, so
 * the resource does turn off and the records still have to be asked about.
 * @param subscriptions - Subscriptions resolved across the run
 * @param owner - Deployment target being planned
 * @returns Resource keys the run subscribes to
 */
export function subscribedResourceKeys(
  subscriptions: ReadonlyArray<EventSubscription>,
  owner: BuiltDeploymentTarget,
): ReadonlySet<string> {
  return new Set(
    publishingSubscriptions(ownedSubscriptions(subscriptions, owner)).flatMap(
      (subscription) => subscription.key ?? [],
    ),
  );
}

/**
 * Select the subscriptions pointing at resources the given target declares.
 * @param subscriptions - Subscriptions resolved across the run
 * @param owner - Deployment target being planned
 * @returns Subscriptions whose subscribed resource belongs to `owner`
 */
export function ownedSubscriptions(
  subscriptions: ReadonlyArray<EventSubscription>,
  owner: BuiltDeploymentTarget,
): EventSubscription[] {
  return subscriptions.filter(
    (subscription) => subscription.owner.config.path === owner.config.path,
  );
}

/**
 * Narrow subscriptions to the ones whose executor actually needs events.
 *
 * A disabled executor never runs, so it must not keep publishing enabled on the
 * resource it names. It stays in the subscription list all the same: its trigger
 * is still deployed, so the name still has to resolve to a declared resource, and
 * a cross-config dependency record still has to survive the executor being
 * disabled and re-enabled.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Subscriptions from executors that will run
 */
function publishingSubscriptions(
  subscriptions: ReadonlyArray<EventSubscription>,
): ReadonlyArray<EventSubscription> {
  return subscriptions.filter((subscription) => !subscription.disabled);
}

/**
 * Collect the TailorDB tables subscribed to among the given subscriptions.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Subscribed tables with their namespaces
 */
export function subscribedTailorDBTables(
  subscriptions: ReadonlyArray<EventSubscription>,
): NamespacedNames {
  return namespacedNames(
    publishingSubscriptions(subscriptions).flatMap(({ trigger, namespace }) =>
      trigger.kind === "tailordb" && namespace !== undefined
        ? [{ namespace, name: trigger.tableName }]
        : [],
    ),
  );
}

/**
 * Collect the resolvers subscribed to among the given subscriptions.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Subscribed resolvers with their namespaces
 */
export function subscribedResolvers(
  subscriptions: ReadonlyArray<EventSubscription>,
): NamespacedNames {
  return namespacedNames(
    publishingSubscriptions(subscriptions).flatMap(({ trigger, namespace }) =>
      trigger.kind === "resolverExecuted" && namespace !== undefined
        ? [{ namespace, name: trigger.resolverName }]
        : [],
    ),
  );
}

/**
 * Collect the IdPs subscribed to among the given subscriptions.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Subscribed IdP names
 */
export function subscribedIdps(
  subscriptions: ReadonlyArray<EventSubscription>,
): ReadonlySet<string> {
  return new Set(
    publishingSubscriptions(subscriptions).flatMap((subscription) =>
      subscription.trigger.kind === "idpUser"
        ? [subscribedIdpName(subscription.subscriber, subscription.trigger) ?? []].flat()
        : [],
    ),
  );
}

/**
 * Collect the Auth services subscribed to among the given subscriptions.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Subscribed Auth service names
 */
export function subscribedAuthServices(
  subscriptions: ReadonlyArray<EventSubscription>,
): ReadonlySet<string> {
  return new Set(
    publishingSubscriptions(subscriptions).flatMap((subscription) =>
      subscription.trigger.kind === "authAccessToken"
        ? [subscribedAuthName(subscription.subscriber, subscription.trigger) ?? []].flat()
        : [],
    ),
  );
}

/**
 * Collect the workflows subscribed to, per event granularity level.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Subscribers keyed by event granularity level
 */
export function subscribedWorkflows(subscriptions: ReadonlyArray<EventSubscription>): {
  execution: WorkflowEventSubscribers;
  jobExecution: WorkflowEventSubscribers;
} {
  const execution = { workflowNames: new Set<string>() };
  const jobExecution = { workflowNames: new Set<string>() };
  for (const { trigger } of publishingSubscriptions(subscriptions)) {
    if (trigger.kind === "workflowExecution") {
      execution.workflowNames.add(trigger.workflowName);
    } else if (trigger.kind === "workflowJobExecution") {
      jobExecution.workflowNames.add(trigger.workflowName);
    }
  }
  return { execution, jobExecution };
}

/**
 * Collect the applications that have to take part in the same deploy for this
 * target's resources to be applied the same way.
 *
 * An executor in another config makes the resource it subscribes to publish
 * events, so deploying this config without that one would resolve the flag from
 * a smaller set of executors and turn publishing off.
 *
 * A resource that declares its publishing option keeps its value either way, so
 * recording a dependency for it would ask about a partial deploy that changes
 * nothing — and `prompt.confirm` rejects outright where it cannot ask, failing a
 * deploy that was never at risk. A disabled subscriber is dropped for the same
 * reason: it holds the flag at `false` already, so the owner deploying alone
 * changes nothing about it.
 *
 * Records are keyed by resource rather than by application: the resource is what
 * carries them, so a record survives the owner being renamed and disappears with
 * the resource itself.
 * @param subscriptions - Subscriptions owned by the target being planned
 * @returns Dependent application ids and reasons, keyed by resource
 */
export function collectDependentApps(
  subscriptions: ReadonlyArray<EventSubscription>,
): DependentAppsByResource {
  const byResource = new Map<string, Map<string, DeployDependencyReason>>();
  for (const { subscriber, owner, pinned, key } of publishingSubscriptions(subscriptions)) {
    if (subscriber.config.path === owner.config.path || pinned || key === undefined) {
      continue;
    }
    const appId = applicationIdOf(subscriber.owner);
    if (appId === undefined) {
      continue;
    }
    const dependents = byResource.get(key) ?? new Map<string, DeployDependencyReason>();
    dependents.set(appId, "publish-events");
    byResource.set(key, dependents);
  }
  return byResource;
}

/**
 * Collect explicit `publishEvents` values declared on this target's workflow jobs.
 * @param target - Deployment target being planned
 * @returns Explicit flags keyed by job name
 */
export function collectWorkflowJobPublishEvents(
  target: BuiltDeploymentTarget,
): ReadonlyMap<string, boolean> {
  const jobPublishEvents = new Map<string, boolean>();
  for (const job of target.application.workflowService?.jobs ?? []) {
    if (job.publishEvents !== undefined) {
      jobPublishEvents.set(job.name, job.publishEvents);
    }
  }
  return jobPublishEvents;
}

/** Executor trigger kinds that name a resource which publishes events. */
type PublishingTrigger = Extract<
  Executor["trigger"],
  {
    kind:
      | "tailordb"
      | "resolverExecuted"
      | "idpUser"
      | "authAccessToken"
      | "workflowExecution"
      | "workflowJobExecution";
  }
>;

/**
 * What one subscribing config can see, in the same terms the executor's own
 * namespace resolution uses.
 */
type SubscriberVisibility = {
  tailorDBTypes: NamespacesByName;
  resolvers: NamespacesByName;
  idps: ReadonlySet<string>;
};

function collectSubscriberVisibility(
  subscriber: BuiltDeploymentTarget,
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): SubscriberVisibility {
  return {
    tailorDBTypes: collectVisibleTailorDBTypeNamespaces(subscriber, targets),
    resolvers: collectVisibleResolverNamespaces(subscriber, targets),
    idps: collectVisibleIdpNames(subscriber, targets),
  };
}

/** Candidate owners the subscriber's view leaves, or that it cannot tell apart. */
type OwnerCandidates = BuiltDeploymentTarget[] | "ambiguous";

/** How to find one event-publishing resource in a deployment target. */
type EventSourceLookup = {
  /** Resource named in error messages, e.g. `TailorDB table "Order"`. */
  resource: string;
  /** The trigger, narrowed to a kind that names a publishing resource. */
  trigger: PublishingTrigger;
  /** Namespace of a TailorDB table or resolver, when the subscriber resolves it to one. */
  namespace?: string | undefined;
  /**
   * Whether `target` declares the resource, or the namespace the trigger names for it.
   *
   * Matching a namespaced resource on its name alone would count a same-named
   * resource in a namespace the subscriber does not resolve it to, and drop the
   * subscription as ambiguous or give it to the wrong owner.
   */
  declaredBy: (target: BuiltDeploymentTarget) => boolean | undefined;
  /**
   * Whether `target` declares the publishing option on the resource, so the value does
   * not depend on which configs the run covers.
   */
  pinned: (target: BuiltDeploymentTarget) => boolean;
  /**
   * Stable identity of the subscribed resource inside its owner, used to key the
   * dependency records. Undefined when the owner does not declare it after all.
   */
  keyIn: (owner: BuiltDeploymentTarget) => string | undefined;
  /** Narrow peer configs to the ones the subscriber's own view resolves to. */
  narrowOwners: (candidates: ReadonlyArray<BuiltDeploymentTarget>) => OwnerCandidates;
  /**
   * What `target` declares as owned elsewhere that could hold this resource,
   * described for an error message. Undefined for a resource kind that cannot be
   * referenced from another config at all.
   */
  externalHint: (target: BuiltDeploymentTarget) => string | undefined;
  /**
   * Whether a run without the config that declares the resource leaves the subscription out
   * instead of failing, for a resource that can be owned outside every config.
   */
  skipsMissingOwner?: boolean | undefined;
  /**
   * For a TailorDB table or resolver: the error when the subscriber cannot subscribe because it
   * does not declare the namespace the trigger names, or any namespace that `peers` define the
   * resource in. Undefined when that is not the reason.
   */
  undeclaredError?:
    | ((
        peers: ReadonlyArray<BuiltDeploymentTarget>,
        executor: SubscribingExecutor,
      ) => CLIError | undefined)
    | undefined;
};

/** The kind of namespace a TailorDB table or resolver lives in. */
type NamespaceKind = {
  /** Kind named in error messages, e.g. `TailorDB namespace`. */
  label: string;
  /** `defineConfig()` key that declares namespaces of this kind. */
  configKey: "db" | "resolver";
  resourceType: Extract<ManagedResourceType, "tailordb.service" | "pipeline.service">;
  definesNamespace: (target: BuiltDeploymentTarget, namespace: string) => boolean;
  /** Namespaces of this kind that `target` declares with `external: true`. */
  externalNamespaces: (target: BuiltDeploymentTarget) => ReadonlyArray<string>;
};

const tailorDBNamespaceKind: NamespaceKind = {
  label: "TailorDB namespace",
  configKey: "db",
  resourceType: "tailordb.service",
  definesNamespace: (target, namespace) =>
    target.application.tailorDBServices.some((service) => service.namespace === namespace),
  externalNamespaces: externalTailorDBNamespaces,
};

const resolverNamespaceKind: NamespaceKind = {
  label: "resolver namespace",
  configKey: "resolver",
  resourceType: "pipeline.service",
  definesNamespace: (target, namespace) =>
    target.application.resolverServices.some((service) => service.namespace === namespace),
  externalNamespaces: externalResolverNamespaces,
};

type NamespacedLookupParams = {
  kind: NamespaceKind;
  subscriber: BuiltDeploymentTarget;
  targets: ReadonlyArray<BuiltDeploymentTarget>;
  /** Subscribed resource, named as error messages name it. */
  resource: string;
  /** Name of the TailorDB table or resolver. */
  resourceName: string;
  /** Namespace the trigger names, when it names one. */
  namedNamespace: string | undefined;
  /** Whether a namespace the subscriber defines or declares holds the resource. */
  visible: boolean;
  /** Namespaces of `target` that define the resource. */
  definingIn: (target: BuiltDeploymentTarget) => ReadonlyArray<string>;
};

/**
 * Build the parts of a lookup that depend on which namespaces of a kind the subscriber declares.
 * @param params - The subscriber, the resource, and how its namespaces are found
 * @returns The lookup's external hint and undeclared-namespace error
 */
function namespacedLookup(
  params: NamespacedLookupParams,
): Pick<EventSourceLookup, "externalHint" | "undeclaredError"> {
  const { kind, subscriber, targets, namedNamespace, visible, definingIn } = params;
  const external = kind.externalNamespaces(subscriber);
  // An external namespace no config in the run defines may be the one that holds the
  // resource, which the missing-owner error asks to add to the run.
  const ownerMissing = external.some(
    (namespace) => !targets.some((target) => kind.definesNamespace(target, namespace)),
  );
  const undeclaredIn = (peers: ReadonlyArray<BuiltDeploymentTarget>): string[] => {
    if (peers.length === 0) return [];
    if (namedNamespace !== undefined) {
      return external.includes(namedNamespace) ? [] : [namedNamespace];
    }
    if (visible || ownerMissing) return [];
    return [...new Set(peers.flatMap(definingIn))];
  };
  return {
    externalHint: (target) =>
      describeExternal(
        kind.label,
        kind
          .externalNamespaces(target)
          .filter((name) => namedNamespace === undefined || name === namedNamespace),
      ),
    undeclaredError: (peers, executor) => {
      const [first, ...others] = undeclaredIn(peers);
      return first === undefined
        ? undefined
        : undeclaredNamespaceError({ ...params, executor, namespaces: [first, ...others] });
    },
  };
}

/**
 * TailorDB namespaces the config declares as owned elsewhere.
 * @param target - Deployment target declaring the executor
 * @returns Namespace names declared with `external: true`
 */
function externalTailorDBNamespaces(target: BuiltDeploymentTarget): ReadonlyArray<string> {
  return target.application.externalTailorDBNamespaces;
}

function externalSubgraphNames(
  target: BuiltDeploymentTarget,
  subgraphType: ApplicationSubgraph["Type"],
  localNames: ReadonlySet<string>,
): string[] {
  return target.applications
    .flatMap((application) => application.subgraphs)
    .filter((subgraph) => subgraph.Type === subgraphType && !localNames.has(subgraph.Name))
    .map((subgraph) => subgraph.Name);
}

function externalResolverNamespaces(target: BuiltDeploymentTarget): string[] {
  const local = new Set(target.application.resolverServices.map((service) => service.namespace));
  return externalSubgraphNames(target, "pipeline", local);
}

function externalIdpNames(target: BuiltDeploymentTarget): string[] {
  const local = new Set(target.application.idpServices.map((idp) => idp.name));
  return externalSubgraphNames(target, "idp", local);
}

/**
 * Describe the external declarations that could hold a missing resource.
 * @param kind - Resource kind named in the message, e.g. `TailorDB namespace`
 * @param names - External names the subscribing config declares
 * @returns A phrase for the error message, or undefined when it declares none
 */
function describeExternal(kind: string, names: ReadonlyArray<string>): string | undefined {
  if (names.length === 0) {
    return undefined;
  }
  return `external ${describeNames(kind, names)}`;
}

function describeNames(label: string, names: ReadonlyArray<string>): string {
  const plural = names.length === 1 ? label : `${label}s`;
  return `${plural} ${names.map((name) => `"${name}"`).join(", ")}`;
}

function declaresResolver(
  target: BuiltDeploymentTarget,
  resolverName: string,
): boolean | undefined {
  return (
    target.application.resolverServices.some((service) =>
      Object.values(service.resolvers).some((resolver) => resolver.name === resolverName),
    ) || undefined
  );
}

function declaresIdp(target: BuiltDeploymentTarget, idpName: string): boolean | undefined {
  return target.application.idpServices.some((entry) => entry.name === idpName) || undefined;
}

function declaresAuth(target: BuiltDeploymentTarget, authName: string): boolean | undefined {
  return (
    target.application.authServices.some((service) => service.config.name === authName) || undefined
  );
}

function declaresWorkflow(
  target: BuiltDeploymentTarget,
  workflowName: string,
): boolean | undefined {
  const workflows = Object.values(target.application.workflowService?.workflows ?? {});
  return workflows.some((entry) => entry.name === workflowName) || undefined;
}

// A resource that declares publishEvents keeps that value whatever the run covers,
// so nothing about it needs recording. An explicit `false` with a subscriber is
// rejected by assertNoPublishEventsConflict, which explains that case on its own.
function pinsTailorDBTypeIn(
  target: BuiltDeploymentTarget,
  namespace: string,
  tableName: string,
): boolean {
  return target.application.tailorDBServices.some(
    (service) =>
      service.namespace === namespace &&
      service.types[tableName]?.settings.publishEvents !== undefined,
  );
}

// Resolver names are only namespace-unique, so the namespace the subscriber sees
// the name through is what decides which resolver's declared value applies.
// Searching every namespace would let one namespace's declaration pin another's.
function pinsResolverIn(
  target: BuiltDeploymentTarget,
  namespace: string,
  resolverName: string,
): boolean {
  return target.application.resolverServices.some(
    (service) =>
      service.namespace === namespace &&
      Object.values(service.resolvers).some(
        (resolver) => resolver.name === resolverName && resolver.publishEvents !== undefined,
      ),
  );
}

function pinsIdp(target: BuiltDeploymentTarget, idpName: string): boolean {
  return target.application.idpServices.some(
    (entry) => entry.name === idpName && entry.publishEvents !== undefined,
  );
}

function pinsAuth(target: BuiltDeploymentTarget, authName: string): boolean {
  return target.application.authServices.some(
    (service) =>
      service.config.name === authName && service.config.publishSessionEvents !== undefined,
  );
}

function pinsWorkflow(target: BuiltDeploymentTarget, workflowName: string): boolean {
  return Object.values(target.application.workflowService?.workflows ?? {}).some(
    (entry) => entry.name === workflowName && entry.publishEvents !== undefined,
  );
}

// A workflowJobExecution trigger enables publishing on the jobs the subscribed
// workflow runs, so only those decide whether the value is declared. Reading the
// whole config's jobs instead would call the value unset because some other
// workflow leaves one unset, and `planWorkflow` writes the records per workflow.
function pinsEveryJobOfWorkflow(target: BuiltDeploymentTarget, workflowName: string): boolean {
  const workflow = Object.values(target.application.workflowService?.workflows ?? {}).find(
    (entry) => entry.name === workflowName,
  );
  if (workflow === undefined) return false;
  const jobNames = target.workflowBuildResult?.mainJobDeps[workflow.mainJob.name] ?? [];
  const declared = collectWorkflowJobPublishEvents(target);
  return jobNames.length > 0 && jobNames.every((jobName) => declared.has(jobName));
}

type NamespacedDeclarationParams = {
  /** Namespace the trigger names, when it names one. */
  namedNamespace: string | undefined;
  /** Namespace the subscriber resolves the resource to, when it resolves one. */
  namespace: string | undefined;
  definesNamespace: (target: BuiltDeploymentTarget, namespace: string) => boolean;
  declaresIn: (target: BuiltDeploymentTarget, namespace: string) => boolean;
  declaresAnywhere: (target: BuiltDeploymentTarget) => boolean | undefined;
};

// A trigger that names its namespace belongs to the config defining that namespace, which leaves
// a table or resolver missing there to the executor plan's error.
function declaresNamespacedResource(
  params: NamespacedDeclarationParams,
): EventSourceLookup["declaredBy"] {
  const { namedNamespace, namespace, definesNamespace, declaresIn, declaresAnywhere } = params;
  if (namedNamespace !== undefined) return (target) => definesNamespace(target, namedNamespace);
  if (namespace !== undefined) return (target) => declaresIn(target, namespace);
  return declaresAnywhere;
}

// `declaredBy` has already matched the namespace the subscriber resolves. Without one, a name the
// subscriber sees is held by several namespaces, and a name it cannot see at all is left to the
// missing-owner error.
function ownersOfNamespacedResource(
  candidates: ReadonlyArray<BuiltDeploymentTarget>,
  namespace: string | undefined,
  visibleNamespaces: ReadonlySet<string> | undefined,
): OwnerCandidates {
  if (namespace !== undefined) return [...candidates];
  return visibleNamespaces === undefined ? [] : "ambiguous";
}

function declaresTailorDBTypeIn(
  target: BuiltDeploymentTarget,
  namespace: string,
  tableName: string,
): boolean {
  return target.application.tailorDBServices.some(
    (service) => service.namespace === namespace && Boolean(service.types[tableName]),
  );
}

function declaresResolverIn(
  target: BuiltDeploymentTarget,
  namespace: string,
  resolverName: string,
): boolean {
  return target.application.resolverServices.some(
    (service) =>
      service.namespace === namespace &&
      Object.values(service.resolvers).some((resolver) => resolver.name === resolverName),
  );
}

type EventSourceLookupParams = {
  /** Executor declared by the subscribing config. */
  executor: Executor;
  /** Deployment target declaring the executor. */
  subscriber: BuiltDeploymentTarget;
  /** What the subscribing config can see, by resource kind. */
  visibility: SubscriberVisibility;
  /** Built deployment targets in the run. */
  targets: ReadonlyArray<BuiltDeploymentTarget>;
};

/**
 * Resolve how to find the resource an executor's event trigger subscribes to.
 * @param params - The executor, the config declaring it, and what that config sees in the run
 * @returns The lookup, or undefined for triggers with no publishing resource
 */
function eventSourceLookup(params: EventSourceLookupParams): EventSourceLookup | undefined {
  const { executor, subscriber, visibility, targets } = params;
  const { trigger } = executor;
  switch (trigger.kind) {
    case "tailordb": {
      // Resolved in the same order as the resolver case below; a trigger that names
      // its namespace skips the search.
      const namedNamespace = trigger.namespace;
      const namespace =
        localTailorDBTriggerNamespace(subscriber.application, trigger) ??
        namedNamespace ??
        soleNamespace(visibility.tailorDBTypes.get(trigger.tableName));
      const resource = eventSourceLabel.tailorDBType(trigger.tableName, namedNamespace);
      return {
        resource,
        trigger,
        namespace,
        declaredBy: declaresNamespacedResource({
          namedNamespace,
          namespace,
          definesNamespace: tailorDBNamespaceKind.definesNamespace,
          declaresIn: (target, name) => declaresTailorDBTypeIn(target, name, trigger.tableName),
          declaresAnywhere: (target) =>
            target.application.tailorDBServices.some((service) =>
              Boolean(service.types[trigger.tableName]),
            ),
        }),
        pinned: (target) =>
          namespace !== undefined && pinsTailorDBTypeIn(target, namespace, trigger.tableName),
        keyIn: () => namespace && eventSourceKey.tailorDBType(namespace, trigger.tableName),
        narrowOwners: (candidates) =>
          ownersOfNamespacedResource(
            candidates,
            namespace,
            visibility.tailorDBTypes.get(trigger.tableName),
          ),
        ...namespacedLookup({
          kind: tailorDBNamespaceKind,
          subscriber,
          targets,
          resource,
          resourceName: trigger.tableName,
          namedNamespace,
          visible: visibility.tailorDBTypes.has(trigger.tableName),
          definingIn: (target) =>
            tailorDBNamespacesDefining(target.application.tailorDBServices, trigger.tableName),
        }),
      };
    }
    case "resolverExecuted": {
      // The namespace the subscriber resolves the name through, in the same order
      // the trigger itself resolves it: a locally declared resolver wins, and only
      // then the namespaces the config sees. Reading it back off the owner by bare
      // name would pick whichever namespace comes first instead, and reading only
      // the visible map would call a local name ambiguous because an external
      // namespace happens to hold it too.
      const namedNamespace = trigger.namespace;
      const namespace =
        localResolverTriggerNamespace(subscriber.application, trigger) ??
        namedNamespace ??
        soleNamespace(visibility.resolvers.get(trigger.resolverName));
      const resource = eventSourceLabel.resolver(trigger.resolverName, namedNamespace);
      return {
        resource,
        trigger,
        namespace,
        declaredBy: declaresNamespacedResource({
          namedNamespace,
          namespace,
          definesNamespace: resolverNamespaceKind.definesNamespace,
          declaresIn: (target, name) => declaresResolverIn(target, name, trigger.resolverName),
          declaresAnywhere: (target) => declaresResolver(target, trigger.resolverName),
        }),
        pinned: (target) =>
          namespace !== undefined && pinsResolverIn(target, namespace, trigger.resolverName),
        keyIn: () => namespace && eventSourceKey.resolver(namespace, trigger.resolverName),
        narrowOwners: (candidates) =>
          ownersOfNamespacedResource(
            candidates,
            namespace,
            visibility.resolvers.get(trigger.resolverName),
          ),
        ...namespacedLookup({
          kind: resolverNamespaceKind,
          subscriber,
          targets,
          resource,
          resourceName: trigger.resolverName,
          namedNamespace,
          visible: visibility.resolvers.has(trigger.resolverName),
          definingIn: (target) =>
            resolverNamespacesDefining(target.application, trigger.resolverName),
        }),
      };
    }
    case "idpUser": {
      const idpName = subscribedIdpName(subscriber, trigger);
      if (idpName === undefined) {
        return undefined;
      }
      return {
        resource: publishEventsConflict.idpService(idpName).resource,
        trigger,
        declaredBy: (target) => declaresIdp(target, idpName),
        pinned: (target) => pinsIdp(target, idpName),
        keyIn: () => eventSourceKey.idp(idpName),
        // IdP namespace names are unique across a run, so there is nothing to
        // tell apart once the subscriber can see the name.
        narrowOwners: (candidates) =>
          visibility.idps.has(idpName)
            ? candidates.filter((target) => declaresIdp(target, idpName))
            : [],
        // The trigger names the IdP, so the hint can be exact rather than a list.
        externalHint: (target) =>
          describeExternal(
            "IdP",
            externalIdpNames(target).filter((name) => name === idpName),
          ),
      };
    }
    case "authAccessToken": {
      const authName = subscribedAuthName(subscriber, trigger);
      if (authName === undefined) {
        return undefined;
      }
      return {
        resource: eventSourceLabel.authService(authName),
        trigger,
        declaredBy: (target) => declaresAuth(target, authName),
        pinned: (target) => pinsAuth(target, authName),
        keyIn: () => eventSourceKey.auth(authName),
        narrowOwners: (candidates) => candidates.filter((target) => declaresAuth(target, authName)),
        externalHint: () => undefined,
        skipsMissingOwner: true,
      };
    }
    case "workflowExecution":
    case "workflowJobExecution":
      return {
        // A job trigger subscribes to the jobs' events, not the workflow's own, so
        // naming the workflow would read as if its publishEvents were at stake.
        resource:
          trigger.kind === "workflowExecution"
            ? eventSourceLabel.workflow(trigger.workflowName)
            : eventSourceLabel.workflowJobs(trigger.workflowName),
        trigger,
        declaredBy: (target) => declaresWorkflow(target, trigger.workflowName),
        pinned: (target) =>
          trigger.kind === "workflowExecution"
            ? pinsWorkflow(target, trigger.workflowName)
            : pinsEveryJobOfWorkflow(target, trigger.workflowName),
        keyIn: () =>
          trigger.kind === "workflowExecution"
            ? eventSourceKey.workflow(trigger.workflowName)
            : eventSourceKey.workflowJobs(trigger.workflowName),
        narrowOwners: (candidates) =>
          candidates.filter((target) => declaresWorkflow(target, trigger.workflowName)),
        // A workflow has no `external` declaration to check.
        externalHint: () => undefined,
      };
    default:
      return undefined;
  }
}
/**
 * Reject a cross-config subscription whose dependency cannot be recorded.
 *
 * Records live on the subscribed resource, so there is always somewhere to put
 * one. What can be missing is the dependent's name: the record identifies it by
 * application id, and a subscriber that resolves without one cannot be recorded,
 * leaving the next deploy of the owner alone to turn publishing off unannounced.
 *
 * The check applies only to a run that writes: `--dry-run` leaves every id
 * uninjected, so demanding one there would reject configs a real deploy gives one.
 * @param subscriptions - Every event subscription resolved for the run
 * @param writes - Whether this run applies changes rather than only reporting them
 */
export function assertRecordableDependencies(
  subscriptions: ReadonlyArray<EventSubscription>,
  writes: boolean,
): void {
  for (const { subscriber, owner, executorName, resource, pinned } of publishingSubscriptions(
    subscriptions,
  )) {
    if (subscriber.config.path === owner.config.path) continue;
    if (pinned) continue;
    if (!writes) continue;
    const appId = applicationIdOf(subscriber.owner);
    // An id that cannot form a label key fails the same way as a missing one, and
    // it has to fail here: the write happens partway through apply, once sibling
    // resources have already been mutated.
    if (appId !== undefined && dependedByAppLabelKey(appId) !== undefined) continue;
    const cause =
      appId === undefined
        ? `${subscriber.config.path} resolves without an "id" — a config that re-exports ` +
          `defineConfig() from another file never gets one`
        : `${subscriber.config.path} resolves to the id "${appId}", which is not the lowercase ` +
          `UUID deploy writes`;
    const fix =
      appId === undefined
        ? `Call defineConfig() inline in ${subscriber.config.path} so deploy can manage its "id".`
        : `Restore the generated value in ${subscriber.config.path}'s "id".`;
    throw CLIError({
      code: "EVENT_SUBSCRIPTION_OWNER_UNRECORDED",
      message: `Executor "${executorName}" in ${subscriber.config.path} subscribes to ${resource} in ${owner.config.path}, which would enable event publishing on it for this deploy only. ${cause} — so deploy cannot record which config the dependency belongs to.`,
      details: `Deploying ${owner.config.path} alone later would turn publishing back off without asking.`,
      suggestion: fix,
    });
  }
}
