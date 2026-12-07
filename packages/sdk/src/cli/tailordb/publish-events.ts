import { CLIError } from "#/cli/errors/errors";
import type { ManagedResourceType } from "#/cli/deploy/managed-resource-type";

/** A resource name with the namespace that defines it. */
export type NamespacedName = { namespace: string; name: string };

/**
 * Names of namespaced resources, such as the TailorDB tables executors subscribe to. A name is
 * looked up together with its namespace, since several namespaces can define one name.
 */
export interface NamespacedNames {
  readonly entries: ReadonlyArray<NamespacedName>;
  has(namespace: string, name: string): boolean;
}

/**
 * Collect namespaced resource names.
 * @param entries - Names with their namespaces; repeats are kept once
 * @returns The names, looked up by namespace and name
 */
export function namespacedNames(entries: Iterable<NamespacedName>): NamespacedNames {
  const byKey = new Map<string, NamespacedName>();
  for (const entry of entries) {
    byKey.set(JSON.stringify([entry.namespace, entry.name]), entry);
  }
  return {
    entries: [...byKey.values()],
    has: (namespace, name) => byKey.has(JSON.stringify([namespace, name])),
  };
}

/** Resource and trigger named in a `publishEvents` opt-out conflict error. */
export type PublishEventsConflict = {
  /** Resource named in the error, e.g. `TailorDB table "Order"`. */
  resource: string;
  /** Executor trigger family named in the error, e.g. `record`. */
  trigger: string;
  /** What the subscribing executors subscribe to. Defaults to `"it"`. */
  subscribesTo?: string | undefined;
  /** Option the resource declares the value with. Defaults to `"publishEvents"`. */
  option?: string | undefined;
};

// Named for a resource whose name several namespaces define, or whose namespace a trigger names.
function inNamespace(namespace: string | undefined): string {
  return namespace === undefined ? "" : ` in namespace "${namespace}"`;
}

/**
 * How each event-publishing resource is named in user-facing messages.
 *
 * Every message naming one of these reads from here, so a conflict error and the
 * confirmation that lists the same resource cannot drift apart.
 */
export const eventSourceLabel = {
  tailorDBType: (name: string, namespace?: string) =>
    `TailorDB table "${name}"${inNamespace(namespace)}`,
  resolver: (name: string, namespace?: string) => `Resolver "${name}"${inNamespace(namespace)}`,
  idpService: (name: string) => `IdP service "${name}"`,
  workflow: (name: string) => `Workflow "${name}"`,
  workflowJob: (name: string) => `Job "${name}"`,
  workflowJobs: (workflowName: string) => `Jobs of workflow "${workflowName}"`,
  authService: (name: string) => `Auth service "${name}"`,
} as const;

/**
 * Name the option a resource declares its event publishing with.
 * @param resourceType - Managed resource type of the publishing resource
 * @returns The option name, as users write it in their config
 */
export function publishEventsOption(resourceType: ManagedResourceType): string {
  return resourceType === "auth.service" ? "publishSessionEvents" : "publishEvents";
}

/** Opt-out conflict details per event-publishing resource. */
export const publishEventsConflict = {
  tailorDBType: (name: string, namespace?: string): PublishEventsConflict => ({
    resource: eventSourceLabel.tailorDBType(name, namespace),
    trigger: "record",
  }),
  resolver: (name: string, namespace?: string): PublishEventsConflict => ({
    resource: eventSourceLabel.resolver(name, namespace),
    trigger: "resolverExecuted",
  }),
  idpService: (name: string): PublishEventsConflict => ({
    resource: eventSourceLabel.idpService(name),
    trigger: "idpUser",
  }),
  workflow: (name: string): PublishEventsConflict => ({
    resource: eventSourceLabel.workflow(name),
    trigger: "workflowExecution",
  }),
  workflowJob: (name: string): PublishEventsConflict => ({
    resource: eventSourceLabel.workflowJob(name),
    trigger: "workflowJobExecution",
    subscribesTo: "a workflow that runs it",
  }),
  authService: (name: string): PublishEventsConflict => ({
    resource: eventSourceLabel.authService(name),
    trigger: "authAccessToken",
    option: publishEventsOption("auth.service"),
  }),
} as const;

/**
 * Build the error raised when a resource opts out of publishing that a
 * subscribing executor needs.
 * @param conflict - Resource, trigger, and subscription target named in the error
 * @returns CLIError coded `PUBLISH_EVENTS_CONFLICT`
 */
function publishEventsConflictError(conflict: PublishEventsConflict): CLIError {
  const { resource, trigger, subscribesTo = "it", option = "publishEvents" } = conflict;
  return CLIError({
    code: "PUBLISH_EVENTS_CONFLICT",
    message: `${resource} has "${option}: false", but executors with ${trigger} triggers subscribe to ${subscribesTo}.`,
    suggestion: `Either remove "${option}: false" or remove the matching executor triggers.`,
    context: { trigger },
  });
}

/** The part of an executor that decides whether its triggers need events. */
export type EventSubscribingExecutor = {
  /** Whether the executor is disabled, i.e. deployed but never run. */
  disabled?: boolean | undefined;
};

/**
 * Whether an executor's triggers count toward the resources it subscribes to.
 *
 * A disabled executor never runs, so it needs no events: counting one would keep
 * publishing enabled on the resource its trigger names, and would reject an
 * explicit `publishEvents: false` that nothing actually contradicts.
 * @param executor - Executor declared by the subscribing config
 * @returns Whether the executor's triggers subscribe to anything
 */
export function subscribesToEvents(executor: EventSubscribingExecutor): boolean {
  return !executor.disabled;
}

/** Inputs deciding whether a resource publishes events. */
export type ResolvePublishEventsParams = {
  /** Publishing option declared on the resource, or undefined when unset. */
  explicit: boolean | undefined;
  /** Whether an executor taking part in the same run subscribes to it. */
  subscribed: boolean;
  /** Resource and trigger named when an opt-out conflicts with a subscriber. */
  conflict: PublishEventsConflict;
};

/**
 * Reject an opt-out that a subscribing executor contradicts.
 *
 * Separate from {@link resolvePublishEvents} so a planner can reject the whole
 * config before issuing any request, rather than partway through.
 * @param params - Declared value, subscriber presence, and conflict error details
 */
export function assertNoPublishEventsConflict(params: ResolvePublishEventsParams): void {
  const { explicit, subscribed, conflict } = params;
  if (explicit === false && subscribed) {
    throw publishEventsConflictError(conflict);
  }
}

/**
 * Resolve whether a resource publishes events.
 *
 * An unset value is recomputed from the executors taking part in the run, so
 * removing the last subscribing trigger turns publishing back off. A `deploy`
 * covering several configs counts a subscriber in any of them, so a resource
 * shared across configs needs `publishEvents: true` on the resource itself only
 * to keep publishing when the subscribing config is deployed on its own.
 * @param params - Declared value, subscriber presence, and conflict error details
 * @returns Whether the resource publishes events
 */
export function resolvePublishEvents(params: ResolvePublishEventsParams): boolean {
  assertNoPublishEventsConflict(params);
  return params.explicit ?? params.subscribed;
}
