/**
 * Temporary workflow resources
 *
 * A script that outlives the platform's synchronous execution deadline runs as
 * a function registered in the registry, wrapped in a job function and a
 * workflow that is started asynchronously. These helpers create, find, poll and
 * remove such resources; callers decide what the script is and what its name,
 * labels and wording are.
 */

import * as crypto from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import { PageDirection } from "@tailor-platform/tailor-proto/resource_pb";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import {
  buildMetaRequest,
  type DeployOwner,
  type MetadataLabelWrite,
  resourceTrn,
  withExtraLabels,
  writeMetadataLabelsDirect,
} from "#/cli/deploy/label";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, internalError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning } from "#/cli/errors/warnings";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged, getOrNull, getOrThrow, isNotFoundError } from "#/cli/platform/client";
import { isDeployLockLost } from "#/cli/platform/deploy-lock-lease";
import { pollWithTimeout } from "#/cli/platform/poll-with-timeout";
import { readWithinDeadline } from "#/cli/platform/read-within-deadline";
import { statusNotInFilter } from "#/cli/platform/status-filter";
import { isWorkflowExecutionFailureStatus } from "#/cli/workflow/status";
import type { OperatorClient } from "#/cli/platform/client";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { CallOptions } from "@connectrpc/connect";
import type {
  CreateFunctionRegistryRequestSchema,
  UpdateFunctionRegistryRequestSchema,
} from "@tailor-platform/tailor-proto/function_registry_pb";
import type { Filter } from "@tailor-platform/tailor-proto/resource_pb";
import type { WorkflowExecution } from "@tailor-platform/tailor-proto/workflow_resource_pb";

const CHUNK_SIZE = 64 * 1024;

/**
 * Owner recorded in the labels of every temporary resource. With no `owner` the resources carry
 * only `labels`, so a deploy never claims them.
 */
interface TemporaryResourceOwner {
  /** With no owner the resources carry only `labels`, so a deploy never claims them. */
  owner: DeployOwner | undefined;
  /** Labels written to every resource besides the owner's. */
  labels?: Record<string, string> | undefined;
}

async function temporaryLabelWrite(
  params: TemporaryResourceOwner,
  trn: string,
  extraLabels?: Record<string, string>,
): Promise<MetadataLabelWrite> {
  const metadata = { ...params.labels, ...extraLabels };
  if (params.owner === undefined) return { trn, labels: metadata };
  return withExtraLabels(await buildMetaRequest({ trn, owner: params.owner }), metadata);
}

export interface UploadTemporaryFunctionParams extends TemporaryResourceOwner {
  client: OperatorClient;
  workspaceId: string;
  /** Function registry name. */
  name: string;
  /** Bundled script content. */
  code: string;
  /** Registry description of the function. */
  description: string;
  /** Source placed before the script. */
  prelude?: string | undefined;
  /** Whether the function is new or replaces an existing one's content. */
  mode?: "create" | "update" | undefined;
}

/**
 * Upload a bundled script to the function registry and label it as owned by the app.
 * @param params - Function to upload
 */
export async function uploadTemporaryFunction(
  params: UploadTemporaryFunctionParams,
): Promise<void> {
  const { client, workspaceId, name, code, description, mode = "create" } = params;
  const content = `${params.prelude ?? ""}${code}`;
  const buffer = Buffer.from(content, "utf-8");
  const info = {
    workspaceId,
    name,
    description,
    sizeBytes: BigInt(buffer.length),
    contentHash: crypto.createHash("sha256").update(content, "utf-8").digest("hex"),
  };

  /** @yields {MessageInitShape<typeof CreateFunctionRegistryRequestSchema>} Info header followed by content chunks */
  async function* stream(): AsyncIterable<
    MessageInitShape<typeof CreateFunctionRegistryRequestSchema> &
      MessageInitShape<typeof UpdateFunctionRegistryRequestSchema>
  > {
    yield { payload: { case: "info" as const, value: info } };
    for (let i = 0; i < buffer.length; i += CHUNK_SIZE) {
      yield {
        payload: {
          case: "chunk" as const,
          value: buffer.subarray(i, Math.min(i + CHUNK_SIZE, buffer.length)),
        },
      };
    }
  }

  if (mode === "create") {
    await client.createFunctionRegistry(stream());
  } else {
    await client.updateFunctionRegistry(stream());
  }
  await writeMetadataLabelsDirect(
    client,
    await temporaryLabelWrite(params, resourceTrn(workspaceId, "function_registry", name)),
  );
}

export interface TeardownTemporaryWorkflowParams {
  client: OperatorClient;
  workspaceId: string;
  /** Shared resource name. */
  name: string;
  /** Created workflow id, when it was created. */
  workflowId: string | undefined;
  /** Job functions created under the shared name. */
  jobFunctionNames?: readonly string[] | undefined;
  /** Functions registered under the shared name (default: the shared name). */
  functionNames?: readonly string[] | undefined;
  /** What the resources run, used in warnings (e.g. `migration`). */
  subject: string;
  /** Sentence of the warning telling how a resource left behind gets removed. */
  leftoverNote: string;
  /** Receives the warning for a resource that could not be removed (default: `reportWarning`) */
  warn?: ((message: string) => void) | undefined;
}

/** Longest wait for one removal in {@link teardownTemporaryWorkflow}. */
const REMOVAL_TIMEOUT_MS = 30_000;

/**
 * Remove the temporary resources created for a run.
 *
 * Teardown is best effort: a failure here must not mask the run's own
 * outcome, so a failed removal does not stop the ones after it and is reported
 * as a warning rather than raised. A removal that gets no answer within
 * {@link REMOVAL_TIMEOUT_MS} is given up on, together with the removals after it.
 * @param params - Resources to remove
 * @returns Whether every resource is gone
 */
export async function teardownTemporaryWorkflow(
  params: TeardownTemporaryWorkflowParams,
): Promise<boolean> {
  return await removeTemporaryResources(params, "giveUpAfterTimeout");
}

/** Whether a removal that gets no answer is given up on after {@link REMOVAL_TIMEOUT_MS}. */
type RemovalWait = "giveUpAfterTimeout" | "waitForAnswer";

async function removeTemporaryResources(
  params: TeardownTemporaryWorkflowParams,
  wait: RemovalWait,
): Promise<boolean> {
  const { client, workspaceId, name, workflowId, subject, leftoverNote } = params;
  const warn = (warning: CLIWarning) => {
    if (params.warn) params.warn(warning.message);
    else reportWarning(warning);
  };
  const jobFunctionNames = params.jobFunctionNames ?? [name];
  const steps: [
    label: string,
    resource: string,
    run: (options: CallOptions) => Promise<unknown>,
  ][] = [];
  if (workflowId) {
    steps.push([
      "workflow",
      name,
      (options) => client.deleteWorkflow({ workspaceId, workflowId }, options),
    ]);
  }
  for (const jobFunctionName of jobFunctionNames) {
    steps.push([
      "job function",
      jobFunctionName,
      (options) => client.deleteWorkflowJobFunction({ workspaceId, jobFunctionName }, options),
    ]);
  }
  for (const functionName of params.functionNames ?? [name]) {
    steps.push([
      "function",
      functionName,
      (options) => client.deleteFunctionRegistry({ workspaceId, name: functionName }, options),
    ]);
  }

  let removedAll = true;
  for (const [index, [label, resource, run]] of steps.entries()) {
    const controller = new AbortController();
    const timer =
      wait === "giveUpAfterTimeout"
        ? setTimeout(() => controller.abort(), REMOVAL_TIMEOUT_MS)
        : undefined;
    try {
      await run({ signal: controller.signal });
    } catch (error) {
      // An already-absent resource means teardown's goal is met; anything else
      // leaves a resource behind and has to stay diagnosable.
      if (isNotFoundError(error)) continue;
      removedAll = false;
      if (controller.signal.aborted) {
        const kept = steps.slice(index).map(([kind, keptName]) => ({ kind, name: keptName }));
        const keptList = kept.map((item) => `${item.kind} '${item.name}'`);
        warn({
          type: "temporaryResourcesRemain",
          message:
            `The temporary ${subject} ${new Intl.ListFormat("en").format(keptList)} may remain. ${leftoverNote} ` +
            `Reason: the removal of the ${label} '${resource}' got no answer within ${REMOVAL_TIMEOUT_MS / 1000} seconds.`,
          context: { subject, resources: kept },
        });
        break;
      }
      warn({
        type: "temporaryResourcesRemain",
        message:
          `Could not remove the temporary ${subject} ${label} '${resource}'. ${leftoverNote} ` +
          `Reason: ${error instanceof Error ? error.message : String(error)}`,
        context: {
          subject,
          resources: [{ kind: label, name: resource }],
          error: errorToJson(error).error,
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return removedAll;
}

/**
 * Find a temporary workflow by name, if it still exists.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Shared resource name
 * @returns Workflow id, or undefined when no such workflow exists
 */
export async function findTemporaryWorkflowId(
  client: OperatorClient,
  workspaceId: string,
  name: string,
): Promise<string | undefined> {
  const response = await getOrNull(() =>
    client.getWorkflowByName({ workspaceId, workflowName: name }),
  );
  return response?.workflow?.id;
}

/**
 * List the newest executions of a temporary workflow.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Shared resource name
 * @returns The newest executions first, or none when the workflow does not exist
 */
export async function listTemporaryWorkflowExecutions(
  client: OperatorClient,
  workspaceId: string,
  name: string,
): Promise<WorkflowExecution[]> {
  const response = await getOrNull(() =>
    client.listWorkflowExecutions({
      workspaceId,
      workflowName: name,
      pageSize: 20,
      pageDirection: PageDirection.DESC,
    }),
  );
  return response?.executions ?? [];
}

/**
 * Filter that matches the executions that have not finished.
 * @returns Filter that leaves out the statuses {@link isExecutionActive} rejects
 */
export function activeWorkflowExecutionFilter(): Filter {
  const finished = Object.values(WorkflowExecution_Status).filter(
    (status): status is WorkflowExecution_Status =>
      typeof status === "number" &&
      (status === WorkflowExecution_Status.SUCCESS || isWorkflowExecutionFailureStatus(status)),
  );
  return statusNotInFilter(finished);
}

/**
 * Find the newest execution of a temporary workflow that has not finished.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Shared resource name
 * @returns The execution, or undefined when none is running or the workflow does not exist
 */
export async function findActiveTemporaryWorkflowExecution(
  client: OperatorClient,
  workspaceId: string,
  name: string,
): Promise<WorkflowExecution | undefined> {
  const response = await getOrNull(() =>
    client.listWorkflowExecutions({
      workspaceId,
      workflowName: name,
      pageSize: 1,
      pageDirection: PageDirection.DESC,
      filter: activeWorkflowExecutionFilter(),
    }),
  );
  return response?.executions[0];
}

/**
 * List every execution of a temporary workflow, following the pages, newest first.
 * @param client - Operator client
 * @param workspaceId - Workspace ID
 * @param name - Shared resource name
 * @returns The executions, or none when the workflow does not exist
 */
export async function listAllTemporaryWorkflowExecutions(
  client: OperatorClient,
  workspaceId: string,
  name: string,
): Promise<WorkflowExecution[]> {
  return fetchPaged(async (pageToken, pageSize) => {
    const response = await getOrNull(() =>
      client.listWorkflowExecutions({
        workspaceId,
        workflowName: name,
        pageToken,
        pageSize,
        pageDirection: PageDirection.DESC,
      }),
    );
    return [response?.executions ?? [], response?.nextPageToken ?? ""];
  });
}

/** Leftovers {@link reclaimTemporaryWorkflow} removes. */
export interface ReclaimTemporaryWorkflowParams extends Omit<
  TeardownTemporaryWorkflowParams,
  "workflowId"
> {
  /**
   * Stops the reclaim before it removes anything, the search for the leftovers included, rejecting
   * with the signal's reason; a removal that started finishes.
   */
  signal?: AbortSignal | undefined;
  /** Called once the workflow has been looked up, before anything is removed. */
  onRemoving?: (() => void) | undefined;
}

/**
 * Remove any leftovers from an earlier interrupted run under the same name.
 *
 * The resource name is stable per run kind and `createFunctionRegistry` is
 * create-only, so a retry would otherwise fail on a name collision. Deleting
 * first makes the create path idempotent across retries.
 * @param params - Resources to remove
 */
export async function reclaimTemporaryWorkflow(
  params: ReclaimTemporaryWorkflowParams,
): Promise<void> {
  const { signal, onRemoving, ...removal } = params;
  const workflowId = await withCallSignal(signal, (call) =>
    findTemporaryWorkflowId(call.bind(removal.client), removal.workspaceId, removal.name),
  );
  signal?.throwIfAborted();
  onRemoving?.();
  // A removal given up on can still land after the create that follows and remove the new resource.
  await removeTemporaryResources({ ...removal, workflowId }, "waitForAnswer");
}

export interface CreateTemporaryWorkflowParams extends TemporaryResourceOwner {
  client: OperatorClient;
  workspaceId: string;
  /** Shared resource name; the workflow and its main job function use it. */
  name: string;
  /** Job functions to create on the uploaded function, the main one included. */
  jobFunctionNames: readonly string[];
  /** Function each job function runs, by job function name (default: the shared name). */
  scriptRefs?: Readonly<Record<string, string>> | undefined;
  /** Main job function of the workflow (default: the shared name). */
  mainJobFunctionName?: string | undefined;
  /** What the resources run, used in errors (e.g. `migration`). */
  subject: string;
  /** Extra labels for the workflow. */
  workflowLabels?: Record<string, string> | undefined;
}

/** Ids of the resources {@link createTemporaryWorkflow} created, as soon as each exists. */
export interface CreatedTemporaryWorkflow {
  workflowId?: string | undefined;
  /** Job functions this call created, so a failure rolls back only those */
  jobFunctionNames?: string[] | undefined;
}

/**
 * Create the job functions and the workflow for an uploaded function,
 * labeling each as it is created.
 * @param params - Resources to create
 * @param created - Receives the workflow id and the job function names before labeling, so teardown can remove them
 * @returns Workflow id
 */
export async function createTemporaryWorkflow(
  params: CreateTemporaryWorkflowParams,
  created: CreatedTemporaryWorkflow,
): Promise<string> {
  const { client, workspaceId, name, subject } = params;
  const versions: Record<string, bigint> = {};
  for (const jobFunctionName of params.jobFunctionNames) {
    const { jobFunction } = await client.createWorkflowJobFunction({
      workspaceId,
      jobFunctionName,
      scriptRef: params.scriptRefs?.[jobFunctionName] ?? name,
      publishExecutionEvents: false,
    });
    (created.jobFunctionNames ??= []).push(jobFunctionName);
    await writeMetadataLabelsDirect(
      client,
      await temporaryLabelWrite(
        params,
        resourceTrn(workspaceId, "workflow_job_function", jobFunctionName),
      ),
    );
    const version = jobFunction?.version;
    if (version === undefined) {
      throw internalError(
        `Temporary ${subject} job function '${jobFunctionName}' was created without a version.`,
      );
    }
    versions[jobFunctionName] = version;
  }

  const { workflow } = await client.createWorkflow({
    workspaceId,
    workflowName: name,
    mainJobFunctionName: params.mainJobFunctionName ?? name,
    jobFunctions: versions,
  });
  const workflowId = workflow?.id;
  if (!workflowId) {
    throw internalError(`Temporary ${subject} workflow '${name}' was created without an id.`);
  }
  created.workflowId = workflowId;
  await writeMetadataLabelsDirect(
    client,
    await temporaryLabelWrite(
      params,
      resourceTrn(workspaceId, "workflow", name),
      params.workflowLabels,
    ),
  );
  return workflowId;
}

/** Code of the error {@link pollUntilTerminal} throws when its deadline passes. */
export const POLL_DEADLINE_EXCEEDED = "WORKFLOW_POLL_DEADLINE_EXCEEDED";

export interface PollExecutionOptions {
  /** Called with each polled execution that is still active. */
  onActive?: ((execution: WorkflowExecution) => void | Promise<void>) | undefined;
  /** Called for each poll whose transient error was retried. */
  onPollFailed?: (() => void) | undefined;
}

export interface PollUntilTerminalParams {
  client: OperatorClient;
  workspaceId: string;
  executionId: string;
  /** Poll interval in milliseconds. */
  pollInterval: number;
  /** What the execution runs, used in errors (e.g. `Migration`). */
  subject: string;
  /** Epoch milliseconds after which polling stops with {@link POLL_DEADLINE_EXCEEDED} */
  deadline?: number | undefined;
  /**
   * Stops polling when it aborts, rejecting with its reason. A request bounded by `deadline` is
   * sent with the deadline's signal alone.
   */
  signal: AbortSignal | undefined;
  options?: PollExecutionOptions | undefined;
}

/**
 * Poll a workflow execution until it reaches a terminal state, polling through
 * transient errors.
 * @param params - Execution to poll
 * @returns The execution in its terminal state
 */
export async function pollUntilTerminal(
  params: PollUntilTerminalParams,
): Promise<WorkflowExecution> {
  const {
    client,
    workspaceId,
    executionId,
    pollInterval,
    subject,
    deadline,
    signal,
    options = {},
  } = params;
  const deadlineExceeded = () =>
    CLIError({
      code: POLL_DEADLINE_EXCEEDED,
      message: `${subject} workflow execution '${executionId}' did not finish in time.`,
    });
  return await pollWithTimeout({
    interval: pollInterval,
    remainingMs: () => (deadline === undefined ? undefined : deadline - Date.now()),
    signal,
    send: () =>
      getOrThrow(
        async () => {
          const request = { workspaceId, executionId };
          const lookup = await readWithinDeadline(deadline, (deadlineSignal) => {
            const requestSignal = deadlineSignal ?? signal;
            return requestSignal
              ? client.getWorkflowExecution(request, { signal: requestSignal })
              : client.getWorkflowExecution(request);
          });
          if (lookup.timedOut) throw deadlineExceeded();
          return lookup.value.execution;
        },
        {
          code: "WORKFLOW_EXECUTION_NOT_FOUND",
          message: `${subject} workflow execution '${executionId}' not found.`,
          context: { executionId },
        },
      ),
    onPollFailed: () => options.onPollFailed?.(),
    onResponse: async (execution) => {
      if (!isExecutionActive(execution)) return execution;
      await options.onActive?.(execution);
      return undefined;
    },
    onTimeout: () => {
      throw deadlineExceeded();
    },
  });
}

/**
 * Whether a workflow execution has not reached a terminal state.
 * @param execution - Workflow execution
 * @returns True while the execution is pending or running
 */
export function isExecutionActive(execution: WorkflowExecution): boolean {
  return (
    execution.status !== WorkflowExecution_Status.SUCCESS &&
    !isWorkflowExecutionFailureStatus(execution.status)
  );
}

/** Codes the platform returns for a start before it creates the execution. */
const START_REFUSED_CODES: ReadonlySet<Code> = new Set([
  Code.InvalidArgument,
  Code.NotFound,
  Code.PermissionDenied,
  Code.Unauthenticated,
]);

/**
 * Whether a failed start was refused before the platform created an execution.
 * @param error - Error thrown by the start call
 * @param signal - Signal of the call that sent the start, which rejects with its reason only when
 *   the start was not sent
 * @returns True when no execution can exist
 */
export function isStartRefused(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && error === signal.reason) return true;
  if (isDeployLockLost(error)) return true;
  return error instanceof ConnectError && START_REFUSED_CODES.has(error.code);
}
