/**
 * Lifecycle of the temporary resources behind `tailor workflow run`
 *
 * A run registers a workflow job and the jobs it starts as functions, job functions and a
 * workflow, starts it, and waits. The resources carry the run labels and no owner label, so a
 * deploy never claims them while a run is going.
 */

import { create } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  type FunctionExecution,
  FunctionExecution_Status,
  type FunctionExecutionSummary,
} from "@tailor-platform/tailor-proto/function_resource_pb";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
  PageDirection,
} from "@tailor-platform/tailor-proto/resource_pb";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { recoveryContextArgs } from "#/cli/args/args";
import { resourceTrn, sdkAppIdLabelKey, sdkNameLabelKey } from "#/cli/deploy/label";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, errorSummary, formatCommandHint, isCLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import {
  activeFunctionExecutionFilter,
  isFunctionExecutionTerminalStatus,
  joinFunctionLogMessages,
} from "#/cli/function/function-execution";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged, getOrNull } from "#/cli/platform/client";
import { pollUntil } from "#/cli/platform/poll-until";
import { MAX_DEADLINE_DELAY_MS } from "#/cli/platform/read-within-deadline";
import { eitherSignal } from "#/cli/platform/wait-error";
import { logger } from "#/cli/ui/logger";
import { createLiveJobReader } from "#/cli/workflow/live-job-executions";
import {
  assertMachineUserExists,
  isSuspendedCallRecord,
  liveMainJobExecutionId,
  readOutcome,
  type JobOutput,
  type ScriptWorkflowOutcome,
} from "#/cli/workflow/script-workflow";
import {
  createTemporaryWorkflow,
  findActiveTemporaryWorkflowExecution,
  isExecutionActive,
  isStartRefused,
  POLL_DEADLINE_EXCEEDED,
  listAllTemporaryWorkflowExecutions,
  pollUntilTerminal,
  teardownTemporaryWorkflow,
  uploadTemporaryFunction,
  type CreatedTemporaryWorkflow,
} from "#/cli/workflow/temporary-workflow";
import {
  toWorkflowJobExecutionInfo,
  type WorkflowJobExecutionInfo,
} from "#/cli/workflow/transform";
import {
  functionRunResourceName,
  isFunctionRunResourceName,
  isTemporaryRunResourceName,
  readWorkflowRunMarker,
  runIdStartedAt,
  workflowRunJobFunctionName,
  workflowRunLabels,
  workflowRunResourceName,
} from "#/cli/workflow/workflow-run-labels";
import { omitUndefined } from "#/utils/omit-undefined";
import type { ScriptInvoker } from "#/cli/function/script-executor";
import type { OperatorClient } from "#/cli/platform/client";
import type { Filter } from "@tailor-platform/tailor-proto/resource_pb";
import type { WorkflowExecution } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import type { Jsonifiable } from "type-fest";

const SUBJECT = "workflow run";

/** A run that has not started is kept this long, since another process may be about to start it. */
const NOT_STARTED_GRACE_MS = 60_000;

/** A run that finished is kept this long, so the command waiting for it can still read the outcome. */
const FINISHED_GRACE_MS = 5 * 60_000;

/** Longest time spent reading the result of a run that has already finished. */
const OUTCOME_READ_TIMEOUT_MS = 60_000;

/** Commands that wait for a run they started. */
type WaitingCommand = "workflow run" | "function run";

/** Longest poll interval a waiter may use: it must poll again well within {@link FINISHED_GRACE_MS}. */
const MAX_POLL_INTERVAL_MS = 60_000;

interface StartWorkflowRunBaseParams {
  client: OperatorClient;
  workspaceId: string;
  /** Profile the run uses, kept in the prune command a warning suggests */
  profile: string | undefined;
  runId: string;
  /** Description recorded on the registered functions */
  description: string;
  invoker: ScriptInvoker;
  arg: Jsonifiable | undefined;
  /** Keeps the workflow from being started when it aborts before the start request is sent */
  signal: AbortSignal | undefined;
}

/** A workflow job together with the jobs it starts. */
export interface StartWorkflowRunParams extends StartWorkflowRunBaseParams {
  /** Job the workflow starts with */
  mainJobName: string;
  /** Every job the run needs, the main one included, each bundled to start the others by their run names */
  jobs: readonly { jobName: string; code: string }[];
}

/** A run the platform has accepted. */
export interface StartedWorkflowRun {
  runId: string;
  /** Name of the run's workflow */
  name: string;
  /** Names of the run's functions; each function has a job function of the same name */
  functionNames: string[];
  /** Workflow job each function runs, by function name */
  jobNames: Record<string, string>;
  workflowId: string;
  executionId: string;
}

interface RunFunction {
  name: string;
  code: string;
}

function runFunctions(params: StartWorkflowRunParams): {
  functions: RunFunction[];
  mainFunctionName: string;
} {
  return {
    functions: params.jobs.map(({ jobName, code }) => ({
      name: workflowRunJobFunctionName(params.runId, jobName),
      code,
    })),
    mainFunctionName: workflowRunJobFunctionName(params.runId, params.mainJobName),
  };
}

/**
 * Refuse a run in which two jobs would be registered under one name, which the Platform rejects
 * once the first of them is registered.
 * @param params - Jobs and run id
 */
function assertDistinctFunctionNames(params: StartWorkflowRunParams): void {
  const jobByName = new Map<string, string>();
  for (const { jobName } of params.jobs) {
    const name = workflowRunJobFunctionName(params.runId, jobName);
    const other = jobByName.get(name);
    if (other !== undefined) {
      throw CLIError({
        code: "WORKFLOW_RUN_JOB_NAME_COLLISION",
        message: `The jobs "${other}" and "${jobName}" would both be registered as "${name}".`,
        suggestion: "Rename one of the jobs so that their names differ.",
        command: "workflow run",
      });
    }
    jobByName.set(name, jobName);
  }
}

/**
 * Register the job and the jobs it starts as a temporary workflow and start it once.
 * @param params - Jobs, run id and argument
 * @returns The started run
 */
export async function startWorkflowRun(
  params: StartWorkflowRunParams,
): Promise<StartedWorkflowRun> {
  const { client, workspaceId, profile, runId } = params;
  await assertMachineUserExists({
    client,
    workspaceId,
    invoker: params.invoker,
    signal: params.signal,
  });
  const name = workflowRunResourceName(runId);
  const { functions, mainFunctionName } = runFunctions(params);
  assertDistinctFunctionNames(params);
  const functionNames = functions.map((item) => item.name);
  const owner = {
    owner: undefined,
    labels: workflowRunLabels({ runId }),
  };
  const created: CreatedTemporaryWorkflow = {};
  const uploaded: string[] = [];
  let startSent = false;
  try {
    for (const item of functions) {
      try {
        await withCallSignal(params.signal, (call) =>
          uploadTemporaryFunction({
            ...owner,
            client: call.bind(client),
            workspaceId,
            name: item.name,
            code: item.code,
            description: params.description,
          }),
        );
      } catch (error) {
        // A name that already exists belongs to something else, and an upload the abort kept from
        // being sent created nothing: a rollback must remove neither.
        const notSent = params.signal?.aborted === true && error === params.signal.reason;
        if (!notSent && !(error instanceof ConnectError && error.code === Code.AlreadyExists)) {
          uploaded.push(item.name);
        }
        throw error;
      }
      uploaded.push(item.name);
    }
    const workflowId = await withCallSignal(params.signal, (call) =>
      createTemporaryWorkflow(
        {
          ...owner,
          client: call.bind(client),
          workspaceId,
          name,
          jobFunctionNames: functionNames,
          scriptRefs: Object.fromEntries(functionNames.map((item) => [item, item])),
          mainJobFunctionName: mainFunctionName,
          subject: SUBJECT,
        },
        created,
      ),
    );
    startSent = true;
    const { executionId } = await withCallSignal(params.signal, (call) =>
      call.bind(client).startWorkflow(
        omitUndefined({
          workspaceId,
          workflowId,
          authInvoker: params.invoker,
          arg: params.arg === undefined ? undefined : JSON.stringify(params.arg),
        }),
      ),
    );
    const jobNames = Object.fromEntries(
      params.jobs.map(({ jobName }) => [workflowRunJobFunctionName(runId, jobName), jobName]),
    );
    return { runId, name, functionNames, jobNames, workflowId, executionId };
  } catch (error) {
    if (startSent && !isStartRefused(error, params.signal)) {
      reportWarning({
        type: "workflowRunStartUnconfirmed",
        message:
          `Could not confirm that run ${runId} was not started, so its resources were kept. ` +
          `${pruneHint({ workspaceId, profile })} removes them once the run has finished.`,
        context: { runId },
      });
      throw error;
    }
    await teardownTemporaryWorkflow({
      client,
      workspaceId,
      name,
      workflowId: created.workflowId,
      jobFunctionNames: created.jobFunctionNames ?? [],
      functionNames: uploaded,
      subject: SUBJECT,
      leftoverNote: runLeftoverNote({ workspaceId, profile, includeUnlabeled: !startSent }),
    });
    throw error;
  }
}

export type WorkflowJobRunExecution = WorkflowJobExecutionInfo & {
  /** Name of the workflow job it ran; absent for a wait */
  jobName?: string | undefined;
  /**
   * What it logged; absent for a wait, for a job that could not be read, and in a `running` event
   * for a job that has neither finished nor been seen suspended
   */
  logs?: string | undefined;
  /**
   * What it returned, as JSON text; absent for a wait, for a job that could not be read, and for a
   * job that returned nothing
   */
  result?: string | undefined;
  /**
   * What the job that started it passed to the job or wait, as JSON text; `"{}"` when it passed
   * nothing. It is read from that job while it waits, or after it failed waiting, so it is only
   * there for a call given `onProgress` that polled in time. The job the run started with has none
   */
  arg?: string | undefined;
};

/**
 * Name the workflow job a job execution ran.
 * @param jobNames - Workflow job each function of the run runs, by function name
 * @param job - Job execution of the run
 * @returns The execution, with `jobName` when it ran a job of the run
 */
export function withJobName(
  jobNames: Record<string, string>,
  job: WorkflowJobExecutionInfo,
): WorkflowJobRunExecution {
  const jobName = job.kind.type === "jobFunction" ? jobNames[job.kind.name] : undefined;
  return { ...job, ...(jobName === undefined ? {} : { jobName }) };
}

export interface AwaitWorkflowRunParams {
  client: OperatorClient;
  workspaceId: string;
  /** Profile the run uses, kept in the prune command a warning suggests */
  profile: string | undefined;
  started: StartedWorkflowRun;
  /** Poll interval in milliseconds */
  pollInterval: number;
  /** Longest wait in milliseconds; `Number.POSITIVE_INFINITY` waits until the run ends */
  timeoutMs: number;
  /** Called with each poll that finds the run still going */
  onActive?: ((jobExecutions: WorkflowJobRunExecution[]) => void) | undefined;
  /**
   * Read the suspended jobs of each such poll, and each finished job until it has been read,
   * adding their logs, the result of the finished ones, and the argument of the ones waited for
   */
  readLiveJobs?: boolean | undefined;
  /** Stops waiting when it aborts, rejecting with its reason; the run keeps going */
  signal: AbortSignal | undefined;
  /** Longest time in milliseconds to spend reading the result of a finished run */
  outcomeTimeoutMs?: number | undefined;
}

export type WorkflowRunOutcome =
  | {
      state: "finished";
      result: ScriptWorkflowOutcome;
      /** Empty when the workflow was removed while waiting */
      jobExecutions: WorkflowJobRunExecution[];
    }
  | { state: "timedOut" }
  /** The run ended, but its result could not be read; the resources are kept */
  | {
      state: "outcomeUnavailable";
      reason: string;
      /** Whether the workflow was removed, so its execution can no longer be read through it */
      workflowRemoved: boolean;
    };

/**
 * Wait for a started run. A finished run's resources are removed; a run whose
 * wait ran out is left going with its resources in place.
 * @param params - Run to wait for
 * @returns The result, or that the wait timed out
 */
export async function awaitWorkflowRun(
  params: AwaitWorkflowRunParams,
): Promise<WorkflowRunOutcome> {
  const { client, workspaceId, profile, started, pollInterval, timeoutMs } = params;
  const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : undefined;
  let execution;
  let jobExecutionId: string | undefined;
  const live = params.readLiveJobs
    ? createLiveJobReader({
        client,
        workspaceId,
        pollInterval,
        deadline,
        signal: params.signal,
      })
    : undefined;
  try {
    execution = await pollUntilTerminal({
      client,
      workspaceId,
      executionId: started.executionId,
      pollInterval,
      subject: "Script",
      deadline,
      signal: params.signal,
      options: {
        onActive: async (active) => {
          jobExecutionId = liveMainJobExecutionId(active);
          const rows = active.jobExecutions.map(toWorkflowJobExecutionInfo);
          params.onActive?.(live ? await live.read(active, rows) : rows);
        },
      },
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    if (isCLIError(error) && error.code === POLL_DEADLINE_EXCEEDED) return { state: "timedOut" };
    // A sweep may remove the workflow of a finished run before this waiter looks again. The job's
    // own execution outlives it, so the result is still there if its id was seen while waiting.
    if (isCLIError(error) && error.code === "WORKFLOW_EXECUTION_NOT_FOUND") {
      return await outcomeAfterWorkflowRemoved({
        client,
        workspaceId,
        jobExecutionId,
        lastRead: jobExecutionId ? live?.finishedExecution(jobExecutionId) : undefined,
        pollInterval,
        deadline,
        signal: params.signal,
      });
    }
    throw error;
  }
  const jobPrefix = `${started.name}-`;
  const outputs = new Map<string, JobOutput>();
  let result: ScriptWorkflowOutcome;
  try {
    result = await readOutcome({
      client,
      workspaceId,
      execution,
      pollInterval,
      jobLabel: (name) =>
        started.jobNames[name] ??
        (name.startsWith(jobPrefix) ? name.slice(jobPrefix.length) : name),
      deadline: Date.now() + (params.outcomeTimeoutMs ?? OUTCOME_READ_TIMEOUT_MS),
      signal: params.signal,
      lastRead: live?.finishedExecution,
      onJobRead: (executionId, output) => outputs.set(executionId, output),
      onJobReadFailed: (functionExecutionId, error) => {
        reportWarning({
          type: "workflowLogsNotFetched",
          message: `Could not fetch logs for function execution '${functionExecutionId}': ${errorSummary(error)}`,
          context: {
            workflowExecutionId: started.executionId,
            functionExecutionId,
            error: errorToJson(error).error,
          },
        });
      },
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    return {
      state: "outcomeUnavailable",
      reason: error instanceof Error ? error.message : String(error),
      workflowRemoved: false,
    };
  }
  params.signal?.throwIfAborted();
  // A succeeded workflow whose script is reported as failed only means the job result was unreadable.
  if (execution.status === WorkflowExecution_Status.SUCCESS && !result.success) {
    return {
      state: "outcomeUnavailable",
      reason: result.error ?? "the job result is missing",
      workflowRemoved: false,
    };
  }
  for (const job of execution.jobExecutions) {
    const output = outputs.get(job.executionId);
    if (output) live?.noteCall(job, output.result);
  }
  const jobExecutions = execution.jobExecutions.map((job) => {
    const row = toWorkflowJobExecutionInfo(job);
    const info = withJobName(started.jobNames, live ? live.withArg(row) : row);
    const output = outputs.get(job.executionId);
    if (!output) {
      const { finished: _, ...last } = live?.output(job.id) ?? {};
      return { ...info, ...last };
    }
    const returned =
      output.result !== "" &&
      (job.status === WorkflowJobExecution_Status.SUCCESS || !isSuspendedCallRecord(output.result));
    return { ...info, logs: output.logs, ...(returned ? { result: output.result } : {}) };
  });
  await teardownTemporaryWorkflow({
    client,
    workspaceId,
    name: started.name,
    workflowId: started.workflowId,
    jobFunctionNames: started.functionNames,
    functionNames: started.functionNames,
    subject: SUBJECT,
    leftoverNote: runLeftoverNote({ workspaceId, profile }),
  });
  return { state: "finished", result, jobExecutions };
}

interface OutcomeAfterRemovalParams {
  client: OperatorClient;
  workspaceId: string;
  jobExecutionId: string | undefined;
  /** The job execution as read after it finished, used when it can no longer be read */
  lastRead: FunctionExecution | undefined;
  /** Wait between reads in milliseconds */
  pollInterval: number;
  /** Epoch milliseconds after which reading stops; none when the wait is unlimited */
  deadline: number | undefined;
  signal: AbortSignal | undefined;
}

/**
 * Read the result of a run whose workflow was removed while this command waited,
 * following the job's own execution until it ends.
 * @param params - Job execution to follow and how long to follow it
 * @returns The result, or that it is unavailable because the workflow is gone
 */
async function outcomeAfterWorkflowRemoved(
  params: OutcomeAfterRemovalParams,
): Promise<WorkflowRunOutcome> {
  const { client, workspaceId, jobExecutionId, lastRead, pollInterval, deadline } = params;
  const unavailable = (reason: string): WorkflowRunOutcome => ({
    state: "outcomeUnavailable",
    reason,
    workflowRemoved: true,
  });
  if (!jobExecutionId) {
    return unavailable("the workflow was removed before the job of the run was seen");
  }
  const outcome = await pollUntil<WorkflowRunOutcome>({
    pollInterval,
    deadline,
    signal: params.signal,
    onTimeout: (stage) =>
      unavailable(
        stage === "read"
          ? "reading the job of the run did not finish in time"
          : "the job was still running when the wait ended",
      ),
    onError: (error) => unavailable(error instanceof Error ? error.message : String(error)),
    read: async (signal) => {
      const request = { workspaceId, executionId: jobExecutionId };
      const requestSignal = eitherSignal(signal, params.signal);
      let job = lastRead;
      try {
        const read = await (requestSignal
          ? client.getFunctionExecution(request, { signal: requestSignal })
          : client.getFunctionExecution(request));
        job = read.execution ?? lastRead;
      } catch (error) {
        if (!lastRead) throw error;
      }
      if (!job) return unavailable("the job execution of the run could not be found");
      const logs = joinFunctionLogMessages(job.logEntries);
      const result = job.result;
      if (job.status === FunctionExecution_Status.SUCCESS) {
        if (isSuspendedCallRecord(result)) {
          return unavailable(
            "the job was suspended while it waited for a job it started, and its result was not read before the workflow was removed",
          );
        }
        return { state: "finished", result: { success: true, logs, result }, jobExecutions: [] };
      }
      if (
        job.status === FunctionExecution_Status.FAILED ||
        job.status === FunctionExecution_Status.CANCELED
      ) {
        const canceled = job.status === FunctionExecution_Status.CANCELED;
        const error =
          job.error?.message.trim() ||
          result.trim() ||
          (canceled
            ? "Script execution was canceled"
            : "Script execution failed with unknown error");
        return {
          state: "finished",
          result: { success: false, logs, result, error },
          jobExecutions: [],
        };
      }
      return undefined;
    },
  });
  params.signal?.throwIfAborted();
  return outcome;
}

export interface ReclaimWorkflowRunsParams {
  client: OperatorClient;
  workspaceId: string;
  /** Profile of the command, kept in the prune command a warning suggests */
  profile: string | undefined;
  now: Date;
  /** Also remove a run that finished moments ago (an explicit `workflow prune`) */
  ignoreFinishedGrace?: boolean | undefined;
  /** Also remove resources named like a run's that carry no run label */
  includeUnlabeled?: boolean | undefined;
  /** Send the warning for a failed removal to the debug output only */
  quiet?: boolean | undefined;
}

/** Kind of a resource a run registers. */
type RunResourceKind = "workflow" | "job function" | "function";

/** A resource in the namespace of the temporary resources that carries no run label. */
interface UnlabeledResource {
  kind: RunResourceKind;
  name: string;
}

/** A run kept because it shows no execution and was created moments ago. */
interface DeferredRun {
  /** Name of the run, as `removed` would report it */
  name: string;
  /** When the run is old enough to remove if it still shows no execution */
  retryAt: Date;
}

export interface ReclaimResult {
  /** Names of the runs whose resources were removed */
  removed: string[];
  /** Unlabeled resources found and left in place */
  keptUnlabeled: UnlabeledResource[];
  /** Unlabeled resources removed because `includeUnlabeled` was set */
  removedUnlabeled: UnlabeledResource[];
  /** Runs left in place because they show no execution and were created moments ago */
  deferred: DeferredRun[];
}

interface RunResource {
  kind: RunResourceKind;
  name: string;
  /** Workflow id; only a workflow has one */
  id?: string | undefined;
  createdMs: number | undefined;
  labels: Record<string, string>;
}

interface RunResources {
  workflow?: RunResource | undefined;
  jobFunctions: RunResource[];
  functions: RunResource[];
}

const METADATA_KIND: Record<
  RunResourceKind,
  "workflow" | "workflow_job_function" | "function_registry"
> = {
  workflow: "workflow",
  "job function": "workflow_job_function",
  function: "function_registry",
};

async function listRunResources(client: OperatorClient, workspaceId: string) {
  const [workflows, jobFunctions, functions] = await Promise.all([
    fetchPaged(async (pageToken, pageSize) => {
      const { workflows, nextPageToken } = await client.listWorkflows({
        workspaceId,
        pageToken,
        pageSize,
      });
      return [workflows, nextPageToken];
    }, {}),
    fetchPaged(async (pageToken, pageSize) => {
      const { jobFunctions, nextPageToken } = await client.listWorkflowJobFunctions({
        workspaceId,
        pageToken,
        pageSize,
      });
      return [jobFunctions, nextPageToken];
    }, {}),
    fetchPaged(async (pageToken, pageSize) => {
      const { functions, nextPageToken } = await client.listFunctionRegistries({
        workspaceId,
        pageToken,
        pageSize,
      });
      return [functions, nextPageToken];
    }, {}),
  ]);
  const listed: Omit<RunResource, "labels">[] = [
    ...workflows.map((item) => ({
      kind: "workflow" as const,
      name: item.name,
      id: item.id,
      createdMs: item.createdAt ? timestampMs(item.createdAt) : undefined,
    })),
    ...jobFunctions.map((item) => ({
      kind: "job function" as const,
      name: item.name,
      createdMs: item.createdAt ? timestampMs(item.createdAt) : undefined,
    })),
    ...functions.map((item) => ({
      kind: "function" as const,
      name: item.name,
      createdMs: item.createdAt ? timestampMs(item.createdAt) : undefined,
    })),
  ].filter((item) => isTemporaryRunResourceName(item.name));

  return Promise.all(
    listed.map(async (item): Promise<RunResource> => {
      const response = await getOrNull(() =>
        client.getMetadata({ trn: resourceTrn(workspaceId, METADATA_KIND[item.kind], item.name) }),
      );
      return { ...item, labels: response?.metadata?.labels ?? {} };
    }),
  );
}

function belongsToRun(resource: RunResource, runId: string): boolean {
  const runName = workflowRunResourceName(runId);
  if (resource.kind === "workflow") return resource.name === runName;
  if (resource.name === functionRunResourceName(runId)) return resource.kind === "function";
  return resource.name === runName || resource.name.startsWith(`${runName}-`);
}

/**
 * Remove the resources of runs that have finished. Runs still executing, and
 * runs created moments ago that have not started, are kept. Resources in the
 * namespace of the temporary resources that carry no run label are reported,
 * and removed only when asked.
 * @param params - Workspace to sweep
 * @returns The runs removed, the runs left until they are old enough to remove, and the unlabeled resources found
 */
export async function reclaimWorkflowRuns(
  params: ReclaimWorkflowRunsParams,
): Promise<ReclaimResult> {
  const { client, workspaceId, profile, now } = params;
  const warn = params.quiet ? (message: string) => logger.debug(message) : undefined;
  const result: ReclaimResult = {
    removed: [],
    keptUnlabeled: [],
    removedUnlabeled: [],
    deferred: [],
  };

  const runs = new Map<string, RunResources>();
  const unlabeled: RunResource[] = [];
  for (const resource of await listRunResources(client, workspaceId)) {
    if (
      resource.labels[sdkNameLabelKey] !== undefined ||
      resource.labels[sdkAppIdLabelKey] !== undefined
    ) {
      continue;
    }
    const marker = readWorkflowRunMarker(resource.labels);
    if (!marker) {
      unlabeled.push(resource);
      continue;
    }
    if (!belongsToRun(resource, marker.runId)) continue;
    const run = runs.get(marker.runId) ?? { jobFunctions: [], functions: [] };
    if (resource.kind === "workflow") run.workflow = resource;
    else if (resource.kind === "job function") run.jobFunctions.push(resource);
    else run.functions.push(resource);
    runs.set(marker.runId, run);
  }

  // The job functions and functions of a workflow that is kept are kept with it, labeled or not.
  const keptWorkflows: string[] = [];
  const keep = (name: string) => {
    keptWorkflows.push(name);
  };
  const dependsOnKeptWorkflow = (name: string) =>
    keptWorkflows.some((workflow) => name === workflow || name.startsWith(`${workflow}-`));

  for (const [runId, run] of [...runs].toSorted(([a], [b]) => a.localeCompare(b))) {
    const name = workflowRunResourceName(runId);
    const asyncName = functionRunResourceName(runId);
    const isAsyncRun = !run.workflow && run.functions.some((item) => item.name === asyncName);
    const reportedName = isAsyncRun ? asyncName : name;
    // The workflow may have lost its label while the functions kept theirs, so ask by name.
    const executions = await listAllTemporaryWorkflowExecutions(client, workspaceId, name);
    const functionExecutions = await listFunctionRunExecutions(
      client,
      workspaceId,
      run.functions.filter((item) => item.name === asyncName).map((item) => item.name),
    );
    if (
      executions.some(isExecutionActive) ||
      functionExecutions.some((execution) => !isFunctionExecutionTerminalStatus(execution.status))
    ) {
      keep(name);
      continue;
    }
    if (executions.length === 0 && functionExecutions.length === 0) {
      const createdMs = latestCreatedMs([
        ...(run.workflow ? [run.workflow] : []),
        ...run.jobFunctions,
        ...run.functions,
      ]);
      const startedMs = createdMs ?? runIdStartedAt(runId)?.getTime();
      if (startedMs !== undefined && now.getTime() - startedMs < NOT_STARTED_GRACE_MS) {
        result.deferred.push({
          name: reportedName,
          retryAt: new Date(startedMs + NOT_STARTED_GRACE_MS),
        });
        keep(name);
        continue;
      }
    }
    if (
      !params.ignoreFinishedGrace &&
      finishedWithin([...executions, ...functionExecutions], now, FINISHED_GRACE_MS)
    ) {
      keep(name);
      continue;
    }
    // A workflow that lost its label is not this sweep's to remove unless asked, and the job functions it uses stay with it.
    const stray = run.workflow
      ? undefined
      : unlabeled.find((item) => item.kind === "workflow" && item.name === name);
    if (stray && !params.includeUnlabeled) {
      keep(name);
      continue;
    }
    const gone = await teardownTemporaryWorkflow({
      client,
      workspaceId,
      name,
      workflowId: run.workflow?.id ?? stray?.id,
      jobFunctionNames: run.jobFunctions.map((item) => item.name),
      functionNames: run.functions.map((item) => item.name),
      subject: SUBJECT,
      leftoverNote: runLeftoverNote({
        workspaceId,
        profile,
        includeUnlabeled: stray !== undefined,
      }),
      ...(warn ? { warn } : {}),
    });
    if (gone) result.removed.push(reportedName);
    if (stray) {
      unlabeled.splice(unlabeled.indexOf(stray), 1);
      if (gone) result.removedUnlabeled.push({ kind: stray.kind, name: stray.name });
    }
  }

  const byKind = (kind: RunResourceKind) => unlabeled.filter((item) => item.kind === kind);
  // A workflow goes before the job functions it uses, and those before their functions.
  for (const resource of [
    ...byKind("workflow"),
    ...byKind("job function"),
    ...byKind("function"),
  ]) {
    if (resource.kind !== "workflow" && dependsOnKeptWorkflow(resource.name)) continue;
    if (
      resource.createdMs !== undefined &&
      now.getTime() - resource.createdMs < NOT_STARTED_GRACE_MS
    ) {
      if (resource.kind === "workflow") keep(resource.name);
      continue;
    }
    if (resource.kind === "workflow") {
      if (await findActiveTemporaryWorkflowExecution(client, workspaceId, resource.name)) {
        keep(resource.name);
        continue;
      }
    }
    if (resource.kind === "function" && isFunctionRunResourceName(resource.name)) {
      if (await hasActiveFunctionRunExecution(client, workspaceId, resource.name)) continue;
    }
    const listed = { kind: resource.kind, name: resource.name };
    if (!params.includeUnlabeled) {
      result.keptUnlabeled.push(listed);
      continue;
    }
    const gone = await teardownTemporaryWorkflow({
      client,
      workspaceId,
      name: resource.name,
      workflowId: resource.id,
      jobFunctionNames: resource.kind === "job function" ? [resource.name] : [],
      functionNames: resource.kind === "function" ? [resource.name] : [],
      subject: SUBJECT,
      leftoverNote: runLeftoverNote({ workspaceId, profile, includeUnlabeled: true }),
      ...(warn ? { warn } : {}),
    });
    if (gone) result.removedUnlabeled.push(listed);
  }
  return result;
}

function latestCreatedMs(resources: readonly RunResource[]): number | undefined {
  const times = resources.flatMap((item) => (item.createdMs === undefined ? [] : [item.createdMs]));
  return times.length === 0 ? undefined : Math.max(...times);
}

/**
 * List the executions started directly on the functions of a run, which have no workflow to ask.
 * @param client - Operator client
 * @param workspaceId - Workspace ID
 * @param functionNames - Functions the run registered
 * @returns Every execution of those functions
 */
async function listFunctionRunExecutions(
  client: OperatorClient,
  workspaceId: string,
  functionNames: readonly string[],
): Promise<FunctionExecutionSummary[]> {
  const lists = await Promise.all(
    functionNames.map((name) =>
      fetchPaged(async (pageToken, pageSize) => {
        const { executions, nextPageToken } = await client.listFunctionExecutions({
          workspaceId,
          pageToken,
          pageSize,
          pageDirection: PageDirection.DESC,
          filter: scriptNameFilter(name),
        });
        return [executions, nextPageToken];
      }, {}),
    ),
  );
  return lists.flat();
}

function scriptNameFilter(name: string): Filter {
  return create(FilterSchema, {
    condition: create(ConditionSchema, {
      field: "script_name",
      operator: Condition_Operator.EQ,
      value: { kind: { case: "stringValue", value: name } },
    }),
  });
}

async function hasActiveFunctionRunExecution(
  client: OperatorClient,
  workspaceId: string,
  name: string,
): Promise<boolean> {
  const { executions } = await client.listFunctionExecutions({
    workspaceId,
    pageSize: 1,
    pageDirection: PageDirection.DESC,
    filter: create(FilterSchema, {
      and: [scriptNameFilter(name), activeFunctionExecutionFilter()],
    }),
  });
  return executions.length > 0;
}

function finishedWithin(
  executions: readonly { finishedAt?: WorkflowExecution["finishedAt"] }[],
  now: Date,
  graceMs: number,
): boolean {
  return executions.some(
    (execution) =>
      execution.finishedAt && now.getTime() - timestampMs(execution.finishedAt) < graceMs,
  );
}

/**
 * Remove the resources of finished runs for a caller that must not fail
 * because of it, such as `tailor deploy`.
 * @param params - Workspace to sweep
 * @returns What the sweep found and removed; undefined when the sweep failed
 */
export async function reclaimFinishedWorkflowRuns(
  params: ReclaimWorkflowRunsParams,
): Promise<ReclaimResult | undefined> {
  try {
    return await reclaimWorkflowRuns({ ...params, quiet: true });
  } catch (error) {
    logger.debug(
      `Could not sweep finished workflow runs: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * Refuse a poll interval so long that a finished run could be removed before
 * its waiter polls again.
 * @param intervalMs - Poll interval in milliseconds
 * @param command - Command that waits, named in the error
 */
export function assertPollInterval(
  intervalMs: number,
  command: WaitingCommand = "workflow run",
): void {
  if (intervalMs <= MAX_POLL_INTERVAL_MS) return;
  throw CLIError({
    code: "WORKFLOW_RUN_INTERVAL_TOO_LONG",
    message: `The poll interval must not exceed ${MAX_POLL_INTERVAL_MS / 1000}s.`,
    suggestion:
      `Use a shorter --interval${command === "workflow run" ? " (`pollIntervalMs`)" : ""}: a finished run is only kept for a few minutes, ` +
      "so a waiter polling less often could lose its result.",
    command,
  });
}

/**
 * Refuse a wait longer than a timer can count, which would end the wait as soon as the run starts.
 * @param timeoutMs - Longest time to wait in milliseconds, or infinity to wait without a limit
 * @param command - Command that waits, named in the error
 */
export function assertWaitTimeout(
  timeoutMs: number,
  command: WaitingCommand = "workflow run",
): void {
  if (timeoutMs <= MAX_DEADLINE_DELAY_MS || timeoutMs === Number.POSITIVE_INFINITY) return;
  throw CLIError({
    code: "WORKFLOW_RUN_TIMEOUT_TOO_LONG",
    message: `--timeout must not exceed ${MAX_DEADLINE_DELAY_MS} ms (about 24 days).`,
    suggestion: `Use a shorter --timeout${command === "workflow run" ? " (`timeoutMs`)" : ""}, or omit it to wait without a limit.`,
    command,
  });
}

function serializeWorkflowArg(value: object): string | undefined {
  try {
    return JSON.stringify(value);
  } catch (error) {
    throw invalidWorkflowArg(error instanceof Error ? error.message : String(error));
  }
}

function invalidWorkflowArg(details?: string) {
  return CLIError({
    code: "WORKFLOW_RUN_ARG_NOT_OBJECT",
    message: "The argument of a workflow run must be a JSON object.",
    details,
    suggestion:
      "Wrap the value in an object, for example --arg '{\"value\":5}' (`arg`). " +
      "`function run` accepts any JSON value; `workflow run` does not.",
    command: "workflow run",
  });
}

/**
 * Refuse an argument the platform cannot start a workflow with: it accepts a
 * JSON object or `null`, and ends the execution without a message otherwise.
 * @param value - Argument of the run
 * @returns A copy of the argument as it is serialized, which later changes to `value` do not reach
 */
export function assertWorkflowArg(value: Jsonifiable | undefined): Jsonifiable | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "object" || Array.isArray(value)) throw invalidWorkflowArg();
  // `toJSON` can turn an object into another kind of value, as a `Date` does.
  const serialized = serializeWorkflowArg(value);
  if (serialized !== "null" && !serialized?.startsWith("{")) throw invalidWorkflowArg();
  return JSON.parse(serialized) as Jsonifiable;
}

export interface WorkflowRunHintsParams {
  executionId: string;
  workspaceId: string;
  profile: string | undefined;
}

/**
 * Commands that read a run's outcome and remove its resources, written so they
 * select the workspace and profile the run used.
 * @param params - Run and the context it ran in
 * @returns The two commands, ready to copy
 */
export function workflowRunHints(params: WorkflowRunHintsParams): {
  inspect: string;
  prune: string;
} {
  const context = recoveryContextArgs({ workspaceId: params.workspaceId, profile: params.profile });
  return {
    inspect: formatCommandHint({
      command: "tailor",
      args: ["workflow", "executions", params.executionId, "--logs", ...context],
    }),
    prune: pruneHint({ workspaceId: params.workspaceId, profile: params.profile }),
  };
}

interface PruneHintParams {
  workspaceId: string;
  profile: string | undefined;
  /** Remove the resources that carry no run label as well */
  includeUnlabeled?: boolean | undefined;
}

/**
 * The `workflow prune` command line that selects the workspace and profile a run used.
 * @param params - Workspace, profile, and whether to remove unlabeled resources too
 * @returns Command line for a hint
 */
export function pruneHint(params: PruneHintParams): string {
  return formatCommandHint({
    command: "tailor",
    args: [
      "workflow",
      "prune",
      ...(params.includeUnlabeled ? ["--include-unlabeled"] : []),
      ...recoveryContextArgs({ workspaceId: params.workspaceId, profile: params.profile }),
    ],
  });
}

/**
 * Sentence telling how the resources of a run that could not be removed get removed.
 * @param params - Workspace, profile, and whether the resources carry no run label
 * @returns Sentence for a warning
 */
export function runLeftoverNote(params: PruneHintParams): string {
  return `${pruneHint(params)} retries the removal once the run has finished.`;
}
