import { DurationSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  type CreateWorkflowJobFunctionRequestSchema,
  type CreateWorkflowJobFunctionResponse,
  type CreateWorkflowRequestSchema,
  UpdateWorkflowRequestSchema,
} from "@tailor-platform/tailor-proto/workflow_pb";
import {
  ConcurrencyPolicySchema,
  type WorkflowJobFunctionSummary,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, toError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { type OperatorClient, fetchAll, getOrNull, isRequestFailure } from "#/cli/platform/client";
import { publishEventsConflict, resolvePublishEvents } from "#/cli/tailordb/publish-events";
import { activeWorkflowExecutionFilter } from "#/cli/workflow/temporary-workflow";
import { retryPolicyMessage } from "#/parser/service/workflow/retry-policy";
import { assertDefined } from "#/utils/assert";
import { createChangeSet, type ChangeSet, type HasName } from "./change-set";
import { defineRequestComparison, unsetEmptyMessage, isRequestUnchanged } from "./compare";
import { workflowJobFunctionName } from "./function-registry";
import {
  formatChangeEntriesWithFunctionRegistry,
  type GroupedDisplayEntry,
  type RelatedFunctionRegistryChanges,
} from "./grouped-display";
import { diffKeyed, labeledResourceChecks } from "./keyed-diff";
import {
  addDependencyRecords,
  buildMetaRequest,
  type DependentAppsByResource,
  type DeployOwner,
  eventSourceKey,
  type MetadataLabelWrite,
  resourceTrn,
  type UnchangedAnnotation,
  type WithLabel,
  writeMetadataLabels,
} from "./label";
import {
  MANAGED_RESOURCE_LABELS,
  type ManagedResourceType,
  type OpenExecutions,
} from "./managed-resource-type";
import {
  createOwnershipTracker,
  fetchExistingResourcesWithLabels,
  type OwnershipTracker,
} from "./owned-resource";
import { parseMigrationWorkflowName } from "./tailordb/migration-workflow";
import type { ConcurrencyPolicy, Workflow } from "#/types/workflow.generated";
import type { ApplyPhase } from "./phase";
import type { MessageInitShape } from "@bufbuild/protobuf";

/**
 * Apply workflow changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned workflow changes
 * @param phase - Apply phase
 * @returns Promise that resolves when workflows are applied
 */
export async function applyWorkflow(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planWorkflow>>,
  phase: Extract<ApplyPhase, "create-update" | "delete"> = "create-update",
) {
  const { changeSet } = result;
  if (phase === "create-update") {
    const jobFunctionVersions = await registerJobFunctions(client, result.jobFunctionChanges);

    // Create and update workflows in parallel
    // Each workflow only gets the job function versions it actually uses
    await Promise.all([
      ...changeSet.creates.map(async (create) => {
        const filteredVersions = filterJobFunctionVersions(
          jobFunctionVersions,
          create.usedJobNames,
        );
        await client.createWorkflow({
          ...buildWorkflowValidationShape(create.workspaceId, create.workflow),
          jobFunctions: filteredVersions,
        });
        await writeMetadataLabels(client, create.metaRequest);
      }),
      ...changeSet.updates.map(async (update) => {
        const filteredVersions = filterJobFunctionVersions(
          jobFunctionVersions,
          update.usedJobNames,
        );
        await client.updateWorkflow({
          ...buildWorkflowValidationShape(update.workspaceId, update.workflow),
          jobFunctions: filteredVersions,
        });
        await writeMetadataLabels(client, update.metaRequest);
      }),
      // An unchanged workflow still gets its labels written, because its dependency
      // records can change while its definition does not.
      ...changeSet.unchanged.flatMap((entry) =>
        entry.metaRequest ? [writeMetadataLabels(client, entry.metaRequest)] : [],
      ),
    ]);
  } else {
    await deleteAllSettled(
      changeSet.deletes.map((del) => ({
        resourceType: "workflow" as const,
        resourceName: del.name,
        run: () =>
          client.deleteWorkflow({
            workspaceId: del.workspaceId,
            workflowId: del.workflowId,
          }),
      })),
    );

    await deleteAllSettled(
      result.jobFunctionDeletes.map((del) => ({
        resourceType: "workflow_job_function" as const,
        resourceName: del.jobFunctionName,
        run: () =>
          client.deleteWorkflowJobFunction({
            workspaceId: del.workspaceId,
            jobFunctionName: del.jobFunctionName,
          }),
      })),
    );
  }
}

type DeleteOperation = {
  resourceType: ManagedResourceType;
  resourceName: string;
  run: () => Promise<unknown>;
};

async function deleteAllSettled(operations: readonly DeleteOperation[]) {
  const results = await Promise.allSettled(operations.map((operation) => operation.run()));
  const errors: Error[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      return;
    }
    const operation = assertDefined(operations[index], "operation missing at index");
    const error = result.reason;
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      return;
    }
    if (error instanceof ConnectError && error.code === Code.FailedPrecondition) {
      reportWarning({
        type: "deleteSkippedStillReferenced",
        message: `Skipped deleting ${MANAGED_RESOURCE_LABELS[operation.resourceType]} "${operation.resourceName}" because it is still referenced.`,
        context: { resourceType: operation.resourceType, name: operation.resourceName },
      });
      return;
    }
    errors.push(toError(error));
  });
  const firstError = errors[0];
  if (firstError) {
    throw firstError;
  }
}

type JobFunctionVersions = { [key: string]: bigint };

/**
 * Filter job function versions to only include those used by a workflow
 * @param allVersions - Map of job function names to versions
 * @param usedJobNames - Job names used by the workflow
 * @returns Filtered job function versions
 */
function filterJobFunctionVersions(
  allVersions: JobFunctionVersions,
  usedJobNames: string[],
): JobFunctionVersions {
  const filtered: JobFunctionVersions = {};
  for (const jobName of usedJobNames) {
    if (allVersions[jobName] !== undefined) {
      filtered[jobName] = allVersions[jobName];
    }
  }
  return filtered;
}

/**
 * Send the planned job function creates and updates, and write each one's labels.
 * @param client - Operator client instance
 * @param jobFunctionChanges - Planned job function requests
 * @returns Map of job function names to versions
 */
async function registerJobFunctions(
  client: OperatorClient,
  jobFunctionChanges: JobFunctionChanges,
): Promise<JobFunctionVersions> {
  const register = async (
    item: PlannedJobFunction,
    sent: Promise<Pick<CreateWorkflowJobFunctionResponse, "jobFunction">>,
  ) => {
    const response = await sent;
    await writeMetadataLabels(client, item.metaRequest);
    return { jobName: item.name, version: response.jobFunction?.version };
  };
  const results = await Promise.all([
    ...jobFunctionChanges.creates.map((item) =>
      register(item, client.createWorkflowJobFunction(item.request)),
    ),
    ...jobFunctionChanges.updates.map((item) =>
      register(item, client.updateWorkflowJobFunction(item.request)),
    ),
  ]);

  const jobFunctionVersions: JobFunctionVersions = {};
  for (const { jobName, version } of results) {
    if (version) {
      jobFunctionVersions[jobName] = version;
    }
  }
  return jobFunctionVersions;
}

type JobFunctionRequest = Omit<
  MessageInitShape<typeof CreateWorkflowJobFunctionRequestSchema>,
  "$typeName"
>;

type PlannedJobFunction = {
  name: string;
  request: JobFunctionRequest;
  metaRequest: MetadataLabelWrite;
};

type JobFunctionChanges = {
  creates: PlannedJobFunction[];
  updates: PlannedJobFunction[];
  /** Job functions a workflow uses while no workflow is created or updated, which are not sent. */
  unchanged: Array<HasName & UnchangedAnnotation>;
};

type CreateWorkflow = {
  name: string;
  workspaceId: string;
  workflow: Workflow;
  usedJobNames: string[];
  metaRequest: MetadataLabelWrite;
};

type UpdateWorkflow = {
  name: string;
  workspaceId: string;
  workflow: Workflow;
  usedJobNames: string[];
  metaRequest: MetadataLabelWrite;
};

type DeleteWorkflow = {
  name: string;
  workspaceId: string;
  workflowId: string;
  usedJobNames: string[];
  /** Set by {@link countOpenExecutions}. */
  openExecutions?: OpenExecutions | undefined;
};

type DeleteWorkflowJobFunction = {
  workspaceId: string;
  jobFunctionName: string;
};

function toConcurrencyPolicy(
  policy: ConcurrencyPolicy,
): MessageInitShape<typeof ConcurrencyPolicySchema> {
  return {
    maxConcurrentExecutions: policy.maxConcurrentExecutions,
  };
}

/** Plan-time init shape for Create/UpdateWorkflowRequest (jobFunctions excluded). */
export type WorkflowValidationShape = Omit<
  MessageInitShape<typeof CreateWorkflowRequestSchema>,
  "jobFunctions" | "$typeName"
>;

/**
 * Build the plan-time validation init shape for a workflow.
 * @param workspaceId - Workspace ID
 * @param workflow - Parsed workflow object
 * @returns Init shape suitable for validating against CreateWorkflowRequestSchema and UpdateWorkflowRequestSchema
 */
export function buildWorkflowValidationShape(
  workspaceId: string,
  workflow: Workflow,
): WorkflowValidationShape {
  return {
    workspaceId,
    workflowName: workflow.name,
    mainJobFunctionName: workflow.mainJob.name,
    ...(workflow.retryPolicy && { retryPolicy: retryPolicyMessage(workflow.retryPolicy) }),
    ...(workflow.concurrencyPolicy && {
      concurrencyPolicy: toConcurrencyPolicy(workflow.concurrencyPolicy),
    }),
    publishExecutionEvents: workflow.publishEvents ?? false,
  };
}

/** Executors subscribing to one granularity level of workflow execution events. */
export type WorkflowEventSubscribers = {
  /** Workflow names named by executor triggers. */
  workflowNames: ReadonlySet<string>;
};

/**
 * A workflow whose definition is unchanged but whose dependency records may not
 * be. The plan shows it as unchanged; apply still writes its labels.
 */
type UnchangedWorkflow = {
  name: string;
  metaRequest?: MetadataLabelWrite | undefined;
};

type DesiredWorkflow = {
  name: string;
  /** The workflow with its execution-event publishing resolved. */
  workflow: Workflow;
  usedJobNames: string[];
  metaRequest: MetadataLabelWrite;
};

const workflowComparison = defineRequestComparison({
  schema: UpdateWorkflowRequestSchema,
  excluded: ["workspaceId", "workflowName"],
  normalize: (request) => {
    // The function registry plan compares job function versions; only names count here.
    for (const jobName of Object.keys(request.jobFunctions)) {
      request.jobFunctions[jobName] = 0n;
    }
    if (request.retryPolicy) {
      unsetEmptyMessage({
        schema: DurationSchema,
        owner: request.retryPolicy,
        key: "initialBackoff",
      });
      unsetEmptyMessage({ schema: DurationSchema, owner: request.retryPolicy, key: "maxBackoff" });
    }
    unsetEmptyMessage({
      schema: ConcurrencyPolicySchema,
      owner: request,
      key: "concurrencyPolicy",
    });
  },
});

/** Inputs deciding which workflows and job functions publish execution events. */
export type WorkflowEventPublishing = {
  /** Subscribers of `workflow.workflow_execution.*` events. */
  execution?: WorkflowEventSubscribers | undefined;
  /** Subscribers of `workflow.workflow_execution.job_execution.*` events. */
  jobExecution?: WorkflowEventSubscribers | undefined;
  /** `publishEvents` declared on jobs, keyed by job name. */
  jobPublishEvents?: ReadonlyMap<string, boolean> | undefined;
  /** Dependents the run resolved, keyed by resource. */
  dependentApps?: DependentAppsByResource | undefined;
  /** Stable ids of every application taking part in the run. */
  runAppIds?: ReadonlySet<string> | undefined;
};

const NO_EVENT_SUBSCRIBERS: WorkflowEventSubscribers = {
  workflowNames: new Set(),
};

function isSubscribed(subscribers: WorkflowEventSubscribers, workflowName: string): boolean {
  return subscribers.workflowNames.has(workflowName);
}

type ResolveJobPublishEventsParams = {
  workflows: Record<string, Workflow>;
  mainJobDeps: Record<string, string[]>;
  subscribers: WorkflowEventSubscribers;
  explicit: ReadonlyMap<string, boolean>;
};

/**
 * Job names the given workflows' subscriptions enable.
 *
 * A job execution trigger names a workflow rather than a job, so the value is
 * resolved per job name over the union of the workflows that run it: a job two
 * workflows share stays on while either one is subscribed. Whoever asks whether a
 * job still publishes has to apply that same union, which is why this is shared
 * rather than restated — the two answering it differently is what let a shared
 * job be reported as turning off while a peer subscription kept it on.
 * @param params - Workflows, the jobs each runs, and which are subscribed
 * @param params.workflows - Workflows whose job sets are considered
 * @param params.mainJobDeps - Job names each workflow runs, keyed by its main job
 * @param params.isSubscribed - Whether a workflow's jobs are subscribed in this run
 * @returns Job names those subscriptions enable
 */
export function subscribedWorkflowJobNames(params: {
  workflows: Iterable<{ name: string; mainJob: { name: string } }>;
  mainJobDeps: Record<string, string[]>;
  isSubscribed: (workflowName: string) => boolean;
}): ReadonlySet<string> {
  const { workflows, mainJobDeps, isSubscribed } = params;
  const jobNames = new Set<string>();
  for (const workflow of workflows) {
    if (!isSubscribed(workflow.name)) continue;
    // A missing entry gets a fuller diagnostic from planWorkflow's own loop.
    for (const jobName of mainJobDeps[workflow.mainJob.name] ?? []) {
      jobNames.add(jobName);
    }
  }
  return jobNames;
}

/**
 * Resolve `publishExecutionEvents` for every job function used by a workflow.
 *
 * A job execution trigger names a workflow rather than a job, so a subscription
 * opts in every job that workflow runs.
 * @param params - Workflows, their job dependencies, subscribers, and explicit job flags
 * @returns Resolved flags keyed by job function name
 */
function resolveJobPublishEvents(params: ResolveJobPublishEventsParams): Map<string, boolean> {
  const { workflows, mainJobDeps, subscribers, explicit } = params;
  const usedJobNames = new Set<string>();
  for (const workflow of Object.values(workflows)) {
    // A missing entry gets a fuller diagnostic from planWorkflow's own loop.
    for (const jobName of mainJobDeps[workflow.mainJob.name] ?? []) {
      usedJobNames.add(jobName);
    }
  }
  const subscribedJobNames = subscribedWorkflowJobNames({
    workflows: Object.values(workflows),
    mainJobDeps,
    isSubscribed: (workflowName) => isSubscribed(subscribers, workflowName),
  });

  const resolved = new Map<string, boolean>();
  for (const jobName of usedJobNames) {
    resolved.set(
      jobName,
      resolvePublishEvents({
        explicit: explicit.get(jobName),
        subscribed: subscribedJobNames.has(jobName),
        conflict: publishEventsConflict.workflowJob(jobName),
      }),
    );
  }
  return resolved;
}

/**
 * Collect job functions whose remote publishing flag no longer matches the plan.
 * @param existing - Existing job functions keyed by name
 * @param resolved - Resolved `publishExecutionEvents` keyed by job function name
 * @returns Job function names needing re-registration
 */
function collectStaleJobFunctionNames(
  existing: ReadonlyMap<string, ExistingJobFunction>,
  resolved: ReadonlyMap<string, boolean>,
): Set<string> {
  const stale = new Set<string>();
  for (const [jobName, publishEvents] of resolved) {
    const remote = existing.get(jobName);
    if (remote && remote.publishExecutionEvents !== publishEvents) {
      stale.add(jobName);
    }
  }
  return stale;
}

/**
 * Previous fetch results a replan reuses instead of re-querying the platform for
 * the workflow/job-function state that cannot have changed since the first plan.
 */
export interface PreviousWorkflowExisting {
  existingJobFunctions: ReadonlyMap<string, ExistingJobFunction>;
  existingWorkflows: WithLabel<
    Awaited<ReturnType<OperatorClient["listWorkflows"]>>["workflows"][number]
  >;
}

/**
 * Plan workflow changes and job functions based on current and desired state.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param owner - Owner of the resources the deploy manages
 * @param workflows - Parsed workflows
 * @param mainJobDeps - Main job dependencies by workflow
 * @param unchangedJobFunctions - Job functions already proven unchanged by function registry plan
 * @param eventPublishing - Executor subscriptions and explicit job flags driving execution event publishing
 * @param previousExisting - A prior call's fetched existing job functions/workflows, reused instead of
 *   re-querying the platform
 * @returns Planned workflow changes
 */
export async function planWorkflow(
  client: OperatorClient,
  workspaceId: string,
  owner: DeployOwner,
  workflows: Record<string, Workflow>,
  mainJobDeps: Record<string, string[]>,
  unchangedJobFunctions: ReadonlySet<string> = new Set<string>(),
  eventPublishing: WorkflowEventPublishing = {},
  previousExisting?: PreviousWorkflowExisting,
) {
  const changeSet = createChangeSet<
    CreateWorkflow,
    UpdateWorkflow,
    DeleteWorkflow,
    never,
    UnchangedWorkflow
  >("Workflows");
  const ownership = createOwnershipTracker(owner);
  const unchangedWorkflowJobNames = new Set<string>();
  const retainedWorkflowJobNames = new Set<string>();

  const executionSubscribers = eventPublishing.execution ?? NO_EVENT_SUBSCRIBERS;
  const { dependentApps, runAppIds } = eventPublishing;
  // A workflowJobExecution subscription records on the workflow, so the workflow's
  // own declaration does not settle whether its records still matter. Dropping
  // them while a job it runs leaves publishEvents unset would delete the only
  // signal fetchMissingDependentApps looks for on that workflow.
  const everyJobDeclaresPublishEvents = (workflowName: string): boolean => {
    const jobNames = mainJobDeps[workflows[workflowName]?.mainJob.name ?? ""] ?? [];
    const explicit = eventPublishing.jobPublishEvents ?? new Map<string, boolean>();
    return jobNames.length > 0 && jobNames.every((jobName) => explicit.has(jobName));
  };
  const existingJobFunctions =
    previousExisting?.existingJobFunctions ??
    (await fetchExistingJobFunctions(client, workspaceId));
  const jobFunctionPublishEvents = resolveJobPublishEvents({
    workflows,
    mainJobDeps,
    subscribers: eventPublishing.jobExecution ?? NO_EVENT_SUBSCRIBERS,
    explicit: eventPublishing.jobPublishEvents ?? new Map<string, boolean>(),
  });
  const staleJobFunctionNames = collectStaleJobFunctionNames(
    existingJobFunctions,
    jobFunctionPublishEvents,
  );

  const fetchedWorkflows =
    previousExisting?.existingWorkflows ??
    (await fetchExistingResourcesWithLabels({
      client,
      fetchPage: async (pageToken, pageSize) => {
        const response = await client.listWorkflows({
          workspaceId,
          pageToken,
          pageSize,
        });
        return [response.workflows, response.nextPageToken];
      },
      getName: (resource) => resource.name,
      getTrn: (name) => resourceTrn(workspaceId, "workflow", name),
    }));
  const desired: DesiredWorkflow[] = [];
  for (const workflow of Object.values(workflows)) {
    const metaRequest = addDependencyRecords(
      await buildMetaRequest({ trn: resourceTrn(workspaceId, "workflow", workflow.name), owner }),
      {
        owner,
        key: eventSourceKey.workflow(workflow.name),
        dependentApps,
        runAppIds,
        pinned: workflow.publishEvents !== undefined,
      },
    );
    // The jobs' value is driven by workflowJobExecution subscribers, independently
    // of the workflow's own, so its records live in their own namespace here.
    addDependencyRecords(metaRequest, {
      owner,
      key: eventSourceKey.workflowJobs(workflow.name),
      dependentApps,
      runAppIds,
      pinned: everyJobDeclaresPublishEvents(workflow.name),
      scope: "jobs",
    });
    // Get jobs used by this workflow from mainJobDeps
    const usedJobNames = mainJobDeps[workflow.mainJob.name];
    if (!usedJobNames) {
      throw CLIError({
        code: "WORKFLOW_MAIN_JOB_NOT_FOUND",
        message: `Job "${workflow.mainJob.name}" (mainJob of workflow "${workflow.name}") was not found.`,
        details:
          "Possible causes:\n - The job is not exported as a named export\n - The file containing the job is not included in workflow.files glob pattern",
        suggestion: `Export the job: export const ${workflow.mainJob.name} = createWorkflowJob({ name: "${workflow.mainJob.name}", ... })`,
      });
    }
    usedJobNames.forEach((jobName) => retainedWorkflowJobNames.add(jobName));

    desired.push({
      name: workflow.name,
      workflow: {
        ...workflow,
        publishEvents: resolvePublishEvents({
          explicit: workflow.publishEvents,
          subscribed: isSubscribed(executionSubscribers, workflow.name),
          conflict: publishEventsConflict.workflow(workflow.name),
        }),
      },
      usedJobNames,
      metaRequest,
    });
  }

  await diffKeyed({
    changeSet,
    desired,
    existing: Object.entries(fetchedWorkflows),
    keyOf: (workflow) => workflow.name,
    ...labeledResourceChecks(ownership, "workflow"),
    isConfigUnchanged: ({ workflow, usedJobNames }, existing) =>
      // Job functions are only re-registered while applying a workflow create/update.
      !usedJobNames.some((jobName) => staleJobFunctionNames.has(jobName)) &&
      usedJobNames.every((jobName) => unchangedJobFunctions.has(jobName)) &&
      isRequestUnchanged(
        workflowComparison,
        {
          ...buildWorkflowValidationShape(workspaceId, workflow),
          jobFunctions: Object.fromEntries(usedJobNames.map((jobName) => [jobName, 0n])),
        },
        existing.resource,
      ),
    create: ({ name, workflow, usedJobNames, metaRequest }) => ({
      name,
      workspaceId,
      workflow,
      usedJobNames,
      metaRequest,
    }),
    update: ({ name, workflow, usedJobNames, metaRequest }) => ({
      name,
      workspaceId,
      workflow,
      usedJobNames,
      metaRequest,
    }),
    // The definition matches, but the records may not, so the labels still go.
    unchanged: ({ name, metaRequest }) => ({ name, metaRequest }),
    delete: (_name, existing) => ({
      name: existing.resource.name,
      workspaceId,
      workflowId: existing.resource.id,
      usedJobNames: getExistingWorkflowJobNames(existing.resource),
    }),
  });
  const usedJobNamesByWorkflow = new Map(
    desired.map(({ name, usedJobNames }) => [name, usedJobNames]),
  );
  for (const { name } of changeSet.unchanged) {
    usedJobNamesByWorkflow.get(name)?.forEach((jobName) => unchangedWorkflowJobNames.add(jobName));
  }
  const deletedWorkflowNames = new Set(changeSet.deletes.map(({ name }) => name));
  for (const [name, existing] of Object.entries(fetchedWorkflows)) {
    if (!existing || usedJobNamesByWorkflow.has(name) || deletedWorkflowNames.has(name)) continue;
    // Another app's workflow keeps using its jobs.
    getExistingWorkflowJobNames(existing.resource).forEach((jobName) =>
      retainedWorkflowJobNames.add(jobName),
    );
  }

  const written = [...changeSet.creates, ...changeSet.updates];
  const jobNamesInUse = [
    ...new Set([...unchangedWorkflowJobNames, ...written.flatMap((item) => item.usedJobNames)]),
  ];
  const registered =
    written.length === 0
      ? []
      : await Promise.all(
          jobNamesInUse.map(async (name): Promise<PlannedJobFunction> => ({
            name,
            request: {
              workspaceId,
              jobFunctionName: name,
              scriptRef: workflowJobFunctionName(name),
              publishExecutionEvents: jobFunctionPublishEvents.get(name) ?? false,
            },
            metaRequest: await buildMetaRequest({
              trn: resourceTrn(workspaceId, "workflow_job_function", name),
              owner,
            }),
          })),
        );
  const jobFunctionChanges: JobFunctionChanges = {
    creates: registered.filter((item) => !existingJobFunctions.has(item.name)),
    updates: registered.filter((item) => existingJobFunctions.has(item.name)),
    unchanged: written.length === 0 ? jobNamesInUse.map((name) => ({ name })) : [],
  };
  const jobFunctionDeletes = await planWorkflowJobFunctionDeletes({
    client,
    workspaceId,
    ownership,
    existingJobFunctionNames: [...existingJobFunctions.keys()],
    retainedWorkflowJobNames,
  });

  return {
    changeSet,
    ...ownership.result,
    jobFunctionChanges,
    jobFunctionDeletes,
    existingJobFunctions,
    existingWorkflows: fetchedWorkflows,
  };
}

/**
 * Count the executions that have not ended of each workflow a deploy deletes, for its confirmation.
 * Workflows of TailorDB migrations are left out: a deploy waits for their executions or stops.
 * @param client - Operator client instance
 * @param deletes - Planned workflow deletes, which receive the counts
 */
export async function countOpenExecutions(
  client: OperatorClient,
  deletes: readonly DeleteWorkflow[],
): Promise<void> {
  await Promise.all(
    deletes
      .filter(({ name }) => !parseMigrationWorkflowName(name))
      .map(async (del) => {
        del.openExecutions = await fetchOpenExecutions(client, del);
      }),
  );
}

async function fetchOpenExecutions(
  client: OperatorClient,
  del: DeleteWorkflow,
): Promise<OpenExecutions> {
  try {
    const response = await getOrNull(() =>
      client.listWorkflowExecutions({
        workspaceId: del.workspaceId,
        workflowName: del.name,
        pageSize: 1,
        filter: activeWorkflowExecutionFilter(),
      }),
    );
    return Number(response?.totalCount ?? 0);
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    reportWarning({
      type: "workflowExecutionsNotCounted",
      message: `Could not count the executions of workflow "${del.name}": ${error.message}`,
      context: { name: del.name, error: errorToJson(error).error },
    });
    return "unknown";
  }
}

/** Existing job function as reported by the platform's job function listing. */
type ExistingJobFunction = Pick<WorkflowJobFunctionSummary, "name" | "publishExecutionEvents">;

async function fetchExistingJobFunctions(
  client: OperatorClient,
  workspaceId: string,
): Promise<ReadonlyMap<string, ExistingJobFunction>> {
  const jobFunctions = await fetchAll(async (pageToken, maxPageSize) => {
    const response = await client.listWorkflowJobFunctions({
      workspaceId,
      pageToken,
      pageSize: maxPageSize,
    });
    return [response.jobFunctions, response.nextPageToken];
  });
  return new Map(jobFunctions.map((jobFunction) => [jobFunction.name, jobFunction]));
}

type PlanWorkflowJobFunctionDeletesParams = {
  client: OperatorClient;
  workspaceId: string;
  ownership: OwnershipTracker;
  existingJobFunctionNames: readonly string[];
  retainedWorkflowJobNames: ReadonlySet<string>;
};

async function planWorkflowJobFunctionDeletes(
  params: PlanWorkflowJobFunctionDeletesParams,
): Promise<DeleteWorkflowJobFunction[]> {
  const { client, workspaceId, ownership, existingJobFunctionNames, retainedWorkflowJobNames } =
    params;
  const candidates = existingJobFunctionNames.filter(
    (jobName) => !retainedWorkflowJobNames.has(jobName),
  );
  const owned = await Promise.all(
    candidates.map(async (jobFunctionName) => {
      const { metadata } = await client.getMetadata({
        trn: resourceTrn(workspaceId, "workflow_job_function", jobFunctionName),
      });
      // Record the owner of what is skipped, so remove can say it left something
      // behind instead of reporting that it deleted everything.
      return ownership.ownsRemaining(metadata?.labels, {
        resourceType: "workflow_job_function",
        resourceName: jobFunctionName,
      })
        ? { workspaceId, jobFunctionName }
        : undefined;
    }),
  );
  return owned.filter((item): item is DeleteWorkflowJobFunction => item !== undefined);
}

type WorkflowDisplayEntry = GroupedDisplayEntry;

/**
 * Format workflow changes for grouped dry-run display.
 * @param changeSet - Workflow changes
 * @param workflowJobChanges - Related function registry changes for workflow jobs
 * @param jobFunctionDeletes - Planned workflow job function deletes
 * @returns Display entries for workflow output
 */
export function formatWorkflowChangeEntries(
  changeSet: Pick<
    ChangeSet<CreateWorkflow, UpdateWorkflow, DeleteWorkflow>,
    "creates" | "updates" | "deletes" | "replaces"
  >,
  workflowJobChanges: RelatedFunctionRegistryChanges,
  jobFunctionDeletes: ReadonlyArray<DeleteWorkflowJobFunction>,
): WorkflowDisplayEntry[] {
  const jobFunctionRegistryNames = new Set(
    jobFunctionDeletes.map((del) => workflowJobFunctionName(del.jobFunctionName)),
  );
  const isJobFunctionRegistryDelete = (item: HasName) => jobFunctionRegistryNames.has(item.name);
  return [
    ...formatChangeEntriesWithFunctionRegistry(
      "workflow",
      changeSet,
      {
        ...workflowJobChanges,
        deletes: workflowJobChanges.deletes.filter((item) => !isJobFunctionRegistryDelete(item)),
      },
      (item) =>
        "usedJobNames" in item
          ? item.usedJobNames.map((jobName) => workflowJobFunctionName(jobName))
          : [],
    ),
    ...formatChangeEntriesWithFunctionRegistry(
      "jobFunction",
      {
        creates: [],
        updates: [],
        deletes: jobFunctionDeletes.map((del) => ({ name: del.jobFunctionName })),
        replaces: [],
      },
      {
        creates: [],
        updates: [],
        deletes: workflowJobChanges.deletes.filter(isJobFunctionRegistryDelete),
        replaces: [],
      },
      (item) => [workflowJobFunctionName(item.name)],
    ),
  ];
}

type ExistingWorkflowJobs = {
  mainJobFunctionName?: string | undefined;
  jobFunctions?: Record<string, string | bigint> | undefined;
};

function getExistingWorkflowJobNames(existing: ExistingWorkflowJobs) {
  const jobNames = new Set(Object.keys(existing.jobFunctions ?? {}));
  if (existing.mainJobFunctionName) {
    jobNames.add(existing.mainJobFunctionName);
  }
  return [...jobNames].toSorted();
}
