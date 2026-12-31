/**
 * Script execution through a temporary workflow
 *
 * Synchronous script execution is bound by the platform's 60s function
 * deadline. A script that has to outlive it is registered once as a temporary
 * workflow, started once per argument, and removed when the caller is done.
 * Every start passes its argument to the job as the argument of `main`, the
 * same contract synchronous execution has.
 */

import { Code, ConnectError } from "@connectrpc/connect";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { recoveryContextArgs } from "#/cli/args/args";
import { applicationOwner, type DeployOwner } from "#/cli/deploy/label";
import { CLIError, formatCommandHint } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { joinFunctionLogMessages } from "#/cli/function/function-execution";
import { withCallSignal } from "#/cli/platform/call-signal";
import { readWithinDeadline } from "#/cli/platform/read-within-deadline";
import {
  eitherSignal,
  isRetryableWaitError,
  sendUntilAborted,
  sleep,
} from "#/cli/platform/wait-error";
import {
  createTemporaryWorkflow,
  findActiveTemporaryWorkflowExecution,
  isStartRefused,
  pollUntilTerminal,
  reclaimTemporaryWorkflow,
  teardownTemporaryWorkflow,
  uploadTemporaryFunction,
} from "#/cli/workflow/temporary-workflow";
import { omitUndefined } from "#/utils/omit-undefined";
import type { ScriptExecutionResult, ScriptInvoker } from "#/cli/function/script-executor";
import type { OperatorClient } from "#/cli/platform/client";
import type { CreatedTemporaryWorkflow } from "#/cli/workflow/temporary-workflow";
import type { FunctionExecution } from "@tailor-platform/tailor-proto/function_resource_pb";
import type {
  WorkflowExecution,
  WorkflowJobExecution,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import type { Jsonifiable } from "type-fest";

/** Poll interval while waiting for a started script to finish. */
const POLL_INTERVAL_MS = 3000;

/** Subject of the temporary resources in messages. */
const SUBJECT = "script";

/**
 * Options for {@link withScriptWorkflow}
 */
export interface ScriptWorkflowOptions {
  /** Operator client instance */
  client: OperatorClient;
  /** Workspace ID */
  workspaceId: string;
  /**
   * Name shared by the function, job function and workflow. Stable per kind of
   * run, so a retry reclaims the leftovers of an interrupted one.
   */
  name: string;
  /** Description recorded on the registered function */
  description: string;
  /** Bundled script code exporting `main` */
  code: string;
  /** Auth invoker for the script */
  invoker: ScriptInvoker;
  /**
   * Name of the owning application, recorded in the resources' labels. Omit it when a workspace
   * config owns them.
   */
  appName: string | undefined;
  /** Sentence telling how a resource left behind gets removed */
  leftoverNote: string;
  /** Profile the run uses, carried into the hint of a refusal so the hinted command selects it too */
  profile?: string | undefined;
  /** Poll interval in milliseconds (default: 3000ms) */
  pollIntervalMs?: number | undefined;
  /**
   * Stops the call when it aborts: a setup read before it registers the script stops at once, the
   * rest of the setup before its next step, and a run stops waiting. Each rejects with its reason,
   * which the call rejects with unless `use` catches a run's rejection. An execution the Platform
   * already accepted keeps running, and its resources are left for the next call to remove.
   */
  signal?: AbortSignal | undefined;
}

/**
 * Start the script with an argument and wait for it to finish.
 */
export type RunScript = (arg: Jsonifiable) => Promise<ScriptExecutionResult>;

/**
 * Register the script as a temporary workflow, hand `use` a function that runs
 * it once per argument, and remove the resources afterwards, whether or not
 * `use` threw. They are left for the next call to remove, with a warning, while an
 * execution a run started may still be running: after an abort, a failure to poll it,
 * or a failed start that may have started one. A removal that gets no answer within 30 seconds
 * is given up on, together with the removals after it, with a warning naming the
 * resources that may remain.
 * @param options - Script and where to register it
 * @param use - Receives the function that starts the script
 * @returns What `use` returned
 */
export async function withScriptWorkflow<T>(
  options: ScriptWorkflowOptions,
  use: (run: RunScript) => Promise<T>,
): Promise<T> {
  const { client, workspaceId, name, appName, invoker, leftoverNote, profile, signal } = options;
  const owner: DeployOwner =
    appName === undefined
      ? { kind: "workspace" }
      : applicationOwner({ name: appName, id: undefined });
  const pollInterval = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  signal?.throwIfAborted();
  await assertMachineUserExists({ client, workspaceId, invoker, signal });
  await assertNoActiveScriptWorkflow({ client, workspaceId, names: [name], profile, signal });
  await reclaimTemporaryWorkflow({
    client,
    workspaceId,
    name,
    subject: SUBJECT,
    leftoverNote,
    signal,
  });
  signal?.throwIfAborted();

  const created: CreatedTemporaryWorkflow = {};
  let workflowId: string;
  try {
    await withCallSignal(signal, (call) =>
      uploadTemporaryFunction({
        client: call.bind(client),
        workspaceId,
        name,
        code: options.code,
        description: options.description,
        owner,
      }),
    );
    workflowId = await withCallSignal(signal, (call) =>
      createTemporaryWorkflow(
        {
          client: call.bind(client),
          workspaceId,
          name,
          jobFunctionNames: [name],
          owner,
          subject: SUBJECT,
        },
        created,
      ),
    );
  } catch (error) {
    await teardownTemporaryWorkflow({
      client,
      workspaceId,
      name,
      workflowId: created.workflowId,
      subject: SUBJECT,
      leftoverNote,
    });
    throw error;
  }

  let runsThatMayExecute = 0;
  const run: RunScript = async (arg) => {
    signal?.throwIfAborted();
    const serializedArg = JSON.stringify(arg);
    runsThatMayExecute += 1;
    let executionId: string;
    try {
      ({ executionId } = await withCallSignal(signal, (call) =>
        call.bind(client).startWorkflow({
          workspaceId,
          workflowId,
          authInvoker: invoker,
          arg: serializedArg,
        }),
      ));
    } catch (error) {
      if (isStartRefused(error, signal)) runsThatMayExecute -= 1;
      throw error;
    }
    const execution = await pollUntilTerminal({
      client,
      workspaceId,
      executionId,
      pollInterval,
      subject: "Script",
      signal,
    });
    runsThatMayExecute -= 1;
    const { jobFunctionName: _jobFunctionName, ...outcome } = await readOutcome({
      client,
      workspaceId,
      execution,
      pollInterval,
      signal,
    });
    return outcome;
  };

  try {
    signal?.throwIfAborted();
    return await use(run);
  } finally {
    if (runsThatMayExecute === 0) {
      await teardownTemporaryWorkflow({
        client,
        workspaceId,
        name,
        workflowId,
        subject: SUBJECT,
        leftoverNote,
      });
    } else {
      const resources = [
        { kind: "workflow", name },
        { kind: "job function", name },
        { kind: "function", name },
      ];
      const keptList = resources.map((resource) => `${resource.kind} '${resource.name}'`);
      reportWarning({
        type: "temporaryResourcesRemain",
        message:
          `The temporary ${SUBJECT} ${new Intl.ListFormat("en").format(keptList)} are kept, ` +
          "since an execution a run started may still be running. " +
          `Until it finishes, the next run stops with SCRIPT_WORKFLOW_EXECUTION_ACTIVE. ${leftoverNote}`,
        context: { subject: SUBJECT, resources },
      });
    }
  }
}

export interface AssertMachineUserExistsParams {
  client: OperatorClient;
  workspaceId: string;
  invoker: ScriptInvoker;
  /** Stops the check, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * Fail before anything is registered when the machine user does not exist: the platform accepts the
 * start anyway and ends the execution before any job runs, which leaves no message naming the cause.
 * @param params - Machine user the script runs as
 */
export async function assertMachineUserExists(
  params: AssertMachineUserExistsParams,
): Promise<void> {
  const { workspaceId, invoker } = params;
  const machineUser = await withCallSignal(params.signal, (call) =>
    call
      .bind(params.client)
      .getAuthMachineUser(
        omitUndefined({
          workspaceId,
          authNamespace: invoker.namespace,
          name: invoker.machineUserName,
        }),
      )
      .then((response) => response.machineUser)
      .catch((error: unknown) => {
        if (error instanceof ConnectError && error.code === Code.NotFound) return undefined;
        throw error;
      }),
  );
  if (!machineUser) {
    throw CLIError({
      code: "MACHINE_USER_NOT_FOUND",
      message: `Machine user ${invoker.machineUserName} not found in the auth namespace ${invoker.namespace}.`,
    });
  }
}

/**
 * Options for {@link assertNoActiveScriptWorkflow}
 */
export interface AssertNoActiveScriptWorkflowOptions {
  /** Operator client instance */
  client: OperatorClient;
  /** Workspace ID */
  workspaceId: string;
  /** Names of the temporary workflows to check */
  names: readonly string[];
  /** Profile the run uses, carried into the hint so the hinted command selects it too */
  profile?: string | undefined;
  /** Stops the check, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * Refuse to go on while an earlier run of one of the workflows is still executing: an interrupted
 * or stopped run leaves its execution running on the platform, and removing the workflow under it would
 * make the execution's outcome unknowable. A caller that deletes data before it runs a script calls this
 * first, so the refusal comes before anything is deleted.
 * @param options - Workflows to check and the workspace they live in
 */
export async function assertNoActiveScriptWorkflow(
  options: AssertNoActiveScriptWorkflowOptions,
): Promise<void> {
  await withCallSignal(options.signal, async (call) => {
    const { workspaceId, names, profile } = options;
    const client = call.bind(options.client);
    for (const name of names) {
      const active = await findActiveTemporaryWorkflowExecution(client, workspaceId, name);
      if (!active) continue;

      throw CLIError({
        code: "SCRIPT_WORKFLOW_EXECUTION_ACTIVE",
        message: `The temporary workflow '${name}' still has an execution that is running (${active.id}).`,
        suggestion:
          "An earlier run that was interrupted or stopped can still be executing. " +
          `Wait for the execution to finish (${formatCommandHint({
            command: "tailor",
            args: [
              "workflow",
              "executions",
              active.id,
              ...recoveryContextArgs({ workspaceId, profile }),
            ],
          })}), then run the command again.`,
        context: { workflowName: name, executionId: active.id },
      });
    }
  });
}

/**
 * Pick the execution of the main job out of a workflow execution's rows. A run that
 * starts other jobs also records theirs, and a wait checkpoint runs no function.
 * @param execution - Workflow execution
 * @returns Function execution id of the main job's last row, or undefined when no job was recorded
 */
export function mainJobExecutionId(execution: WorkflowExecution): string | undefined {
  const jobs = execution.jobExecutions.filter((job) => job.kind.case !== "wait");
  const main = jobs.findLast(
    (job) => (job.position?.depth ?? 0) === 0 && !job.position?.parentWorkflowJobExecutionId,
  );
  return (main ?? jobs.at(-1))?.executionId;
}

/**
 * Pick the function execution of the main job while a run is going. A main job that waits for a job
 * it started is suspended, and is later run again as a function execution of its own; the one
 * it is suspended in only holds a record of the call, so no id is given while it waits.
 * @param execution - Workflow execution that has not finished
 * @returns Function execution id of the main job as it runs, or undefined while it is suspended
 */
export function liveMainJobExecutionId(execution: WorkflowExecution): string | undefined {
  const main = execution.jobExecutions.findLast(
    (job) =>
      job.kind.case !== "wait" &&
      (job.position?.depth ?? 0) === 0 &&
      !job.position?.parentWorkflowJobExecutionId,
  );
  if (!main) return undefined;
  if (
    main.status === WorkflowJobExecution_Status.SUSPEND ||
    main.status === WorkflowJobExecution_Status.WAITING
  ) {
    return undefined;
  }
  return main.executionId;
}

function isEndedWithoutResult(status: WorkflowJobExecution_Status): boolean {
  return (
    status === WorkflowJobExecution_Status.FAILED || status === WorkflowJobExecution_Status.CANCELED
  );
}

/**
 * Tell whether a job's result is the record of a call it suspended in, not a result of its own.
 * @param result - Result text of a function execution
 * @returns True when it has the fields of that record
 */
export function isSuspendedCallRecord(result: string): boolean {
  try {
    const parsed: unknown = JSON.parse(result);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "arg_hash" in parsed &&
      "call_index" in parsed &&
      "job_name" in parsed
    );
  } catch {
    return false;
  }
}

/**
 * Pick the job whose function execution tells how a finished run ended. A run that
 * succeeded ended with its main job. In a run that failed, the main job only reports that
 * a job it started did not return, so the cause is in the deepest job that failed or was canceled.
 * @param execution - Workflow execution in a terminal state
 * @returns Function execution id of that job, or undefined when no job was recorded
 */
export function outcomeJobExecutionId(execution: WorkflowExecution): string | undefined {
  if (execution.status !== WorkflowExecution_Status.SUCCESS) {
    let deepest: WorkflowJobExecution | undefined;
    for (const job of execution.jobExecutions) {
      if (job.kind.case === "wait" || !isEndedWithoutResult(job.status)) continue;
      if (deepest === undefined || (job.position?.depth ?? 0) >= (deepest.position?.depth ?? 0)) {
        deepest = job;
      }
    }
    if (deepest) return deepest.executionId;
  }
  return mainJobExecutionId(execution);
}

/** Reads of the job's function execution tried through transient errors. */
const READ_ATTEMPTS = 3;

export interface ReadOutcomeParams {
  client: OperatorClient;
  workspaceId: string;
  /** Workflow execution in a terminal state */
  execution: WorkflowExecution;
  /** Wait between reads in milliseconds */
  pollInterval: number;
  /** Epoch milliseconds after which reading stops with an error; no limit when omitted */
  deadline?: number | undefined;
  /** Names a job function in the logs of a run that started other jobs (default: its name) */
  jobLabel?: ((jobFunctionName: string) => string) | undefined;
  /** What an earlier read found, used for a job execution that can no longer be read */
  lastRead?: ((executionId: string) => FunctionExecution | undefined) | undefined;
  /** Receives each job execution that was read */
  onJobRead?: ((executionId: string, job: JobOutput) => void) | undefined;
  /** Receives each job execution whose read failed, apart from the one the outcome is read from */
  onJobReadFailed?: ((executionId: string, error: unknown) => void) | undefined;
  /** Stops reading when it aborts, rejecting with its reason */
  signal: AbortSignal | undefined;
}

/** What one job execution logged and returned, unmarked. */
export interface JobOutput {
  logs: string;
  /** Result as JSON text */
  result: string;
}

/** What a finished run reported, and which job it was read from. */
export interface ScriptWorkflowOutcome extends ScriptExecutionResult {
  /** Job function the result and error were read from; its bundle maps the error's stack */
  jobFunctionName?: string | undefined;
}

interface ReadJobParams {
  client: OperatorClient;
  workspaceId: string;
  executionId: string;
  pollInterval: number;
  deadline: number | undefined;
  signal: AbortSignal | undefined;
  /** How often to try a read that fails with a transient error */
  attempts?: number | undefined;
}

export async function readJobExecution(
  params: ReadJobParams,
): Promise<FunctionExecution | undefined> {
  const { client, workspaceId, executionId, pollInterval, deadline, signal } = params;
  const attempts = params.attempts ?? READ_ATTEMPTS;
  const timeoutError = () =>
    CLIError({
      code: "SCRIPT_OUTCOME_READ_TIMEOUT",
      message: `Reading the result of execution '${executionId}' did not finish in time.`,
    });
  const request = { workspaceId, executionId };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const read = await sendUntilAborted(
        () =>
          readWithinDeadline(deadline, (deadlineSignal) => {
            const requestSignal = eitherSignal(deadlineSignal, signal);
            return requestSignal
              ? client.getFunctionExecution(request, { signal: requestSignal })
              : client.getFunctionExecution(request);
          }),
        signal,
      );
      if (read.timedOut) throw timeoutError();
      return read.value.execution;
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) return undefined;
      if (attempt === attempts || !isRetryableWaitError(error)) throw error;
      const wait =
        deadline === undefined
          ? pollInterval
          : Math.min(pollInterval, Math.max(0, deadline - Date.now()));
      await sleep(wait, signal);
    }
  }
  return undefined;
}

/**
 * Read the logs and result of a finished run. A workflow execution carries
 * neither; both live on the function executions of its jobs, and the run's
 * outcome is lost if they cannot be read, so a transient error is retried.
 * The result and error come from the job {@link outcomeJobExecutionId} picks;
 * a run that started other jobs reports the logs of every one of them, each
 * line marked with its job, since teardown removes the workflow they could
 * otherwise be read through.
 * @param params - Execution to read the outcome of
 * @returns Result in the shape synchronous execution reports
 */
export async function readOutcome(params: ReadOutcomeParams): Promise<ScriptWorkflowOutcome> {
  const { client, workspaceId, execution, pollInterval, deadline, signal } = params;
  signal?.throwIfAborted();
  const executionId = outcomeJobExecutionId(execution);
  const read = async (id: string) => {
    const request = { client, workspaceId, executionId: id, pollInterval, deadline, signal };
    try {
      return (await readJobExecution(request)) ?? params.lastRead?.(id);
    } catch (error) {
      signal?.throwIfAborted();
      const last = params.lastRead?.(id);
      if (last) return last;
      throw error;
    }
  };
  const job = executionId ? await read(executionId) : undefined;
  const outcomeRow = execution.jobExecutions.find((row) => row.executionId === executionId);
  const jobFunctionName =
    outcomeRow?.kind.case === "jobFunction" ? outcomeRow.kind.value.name : undefined;

  const rows = execution.jobExecutions.filter((row) => row.kind.case !== "wait");
  let logs: string;
  if (rows.length > 1) {
    // The logs of the other jobs are a courtesy: failing to read one must not hide the outcome.
    const rowJobs = await Promise.all(
      rows.map((row) =>
        row.executionId === executionId
          ? Promise.resolve(job)
          : read(row.executionId).catch((error: unknown) => {
              if (!signal?.aborted) params.onJobReadFailed?.(row.executionId, error);
              return undefined;
            }),
      ),
    );
    signal?.throwIfAborted();
    const blocks: string[] = [];
    for (const [index, row] of rows.entries()) {
      const rowJob = rowJobs[index];
      const text = rowJob ? joinFunctionLogMessages(rowJob.logEntries) : "";
      if (rowJob) params.onJobRead?.(row.executionId, { logs: text, result: rowJob.result });
      if (!text) continue;
      const name = row.kind.case === "jobFunction" ? row.kind.value.name : row.executionId;
      const label = params.jobLabel?.(name) ?? name;
      blocks.push(
        text
          .split("\n")
          .map((line) => `[${label}] ${line}`)
          .join("\n"),
      );
    }
    logs = blocks.join("\n");
  } else {
    logs = job ? joinFunctionLogMessages(job.logEntries) : "";
    if (executionId && job) params.onJobRead?.(executionId, { logs, result: job.result });
  }
  const result = job?.result ?? "";

  if (execution.status === WorkflowExecution_Status.SUCCESS) {
    if (!job) {
      return {
        success: false,
        logs,
        result,
        error:
          "The workflow finished, but the result of its job could not be read, so it is unknown whether the script's changes were applied",
      };
    }
    return { success: true, logs, result, jobFunctionName };
  }
  const canceled = execution.status === WorkflowExecution_Status.CANCELED;
  const error =
    job?.error?.message.trim() ||
    (isSuspendedCallRecord(result) ? "" : result.trim()) ||
    (canceled ? "Script execution was canceled" : "Script execution failed with unknown error");
  return { success: false, logs, result, error, jobFunctionName };
}
