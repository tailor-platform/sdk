import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { AuthInvokerSchema } from "@tailor-platform/tailor-proto/auth_resource_pb";
import * as path from "pathe";
import { z } from "zod";
import { resolveMachineUserInputSource, type MachineUserInputSource } from "#/cli/args/args";
import { parseOptions } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { configOf } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { CLIError, isCLIError } from "#/cli/errors/errors";
import { withCollectedWarnings } from "#/cli/errors/warnings";
import { detectFunctionType } from "#/cli/function/detect";
import { resolveRunMachineUser } from "#/cli/function/run";
import {
  argumentToSend,
  type FunctionArg,
  type FunctionRunTarget,
  type PreparedFunction,
} from "#/cli/function/run-function";
import { withCallSignal } from "#/cli/platform/call-signal";
import { defaultCliDeps, type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { untilAborted } from "#/cli/platform/wait-error";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import {
  assertPollInterval,
  assertWaitTimeout,
  assertWorkflowArg,
  awaitWorkflowRun,
  startWorkflowRun,
  workflowRunHints,
  type StartedWorkflowRun,
} from "#/cli/workflow/workflow-run";
import {
  createRunId,
  createRunIdSuffix,
  workflowRunJobFunctionName,
} from "#/cli/workflow/workflow-run-labels";
import { sweepBeforeRun } from "#/cli/workflow/workflow-run-sweep";
import { KyselyGeneratorID } from "#/plugin/builtin/kysely-type/index";
import { resolvePluginConfig } from "#/plugin/get-plugin-config";
import { assertDefined } from "#/utils/assert";
import { bundleWorkflowRunJobs } from "./run-jobs";
import type { CLIWarning } from "#/cli/errors/warnings";
import type { ScriptWorkflowOutcome } from "#/cli/workflow/script-workflow";
import type { WorkflowJobExecutionInfo } from "#/cli/workflow/transform";
import type { Jsonifiable } from "type-fest";

const DEFAULT_POLL_INTERVAL_MS = 3000;

const waitOptionsSchema = z.strictObject({
  pollIntervalMs: z.number().positive().optional(),
  timeoutMs: z.int().positive().or(z.literal(Number.POSITIVE_INFINITY)).optional(),
});

/** **Beta:** This API may change in future releases. */
export interface RunWorkflowJobAsTemporaryWorkflowOptions {
  /** Path of the file that exports the workflow job */
  file: string;
  /**
   * Name of the workflow job to start with (the `name` of `createWorkflowJob`); the main job of
   * the workflow the file exports as default, or the only job of the file, when undefined
   */
  job?: string | undefined;
  /** Argument of the job: a JSON object or null */
  arg?: Jsonifiable | undefined;
  /** Machine user name; the profile's default when undefined */
  machineUser?: string | undefined;
  /** Path of the config file; the default lookup when undefined */
  configPath?: string | undefined;
  /** Profile that selects the workspace */
  profile?: string | undefined;
  /** Workspace to run in */
  workspaceId?: string | undefined;
  /** Poll interval in milliseconds, at most one minute; 3000 when undefined */
  pollIntervalMs?: number | undefined;
  /** Longest time to wait for the run in whole milliseconds; no limit when undefined */
  timeoutMs?: number | undefined;
  /**
   * Stops waiting when it aborts, rejecting with its reason. A run that has not been started yet
   * is not started. A run that has started keeps going,
   * and its temporary resources stay until `tailor workflow prune` or a later run removes them.
   * An abort that arrives while the resources of a finished run are being removed, after its result
   * has been read, does not discard it: the call returns the result.
   */
  signal?: AbortSignal | undefined;
  /** Receives what happens while the job is run */
  onProgress?: ((event: WorkflowJobRunProgressEvent) => void) | undefined;
}

/**
 * Progress of {@link runWorkflowJobAsTemporaryWorkflow}, discriminated by `type`:
 * - `bundling`: the job and the jobs it starts are being bundled.
 * - `started`: the run has started; its ids read it from the Platform.
 * - `running`: a poll found the run still going.
 *
 * **Beta:** This API may change in future releases.
 */
export type WorkflowJobRunProgressEvent =
  | { type: "bundling"; jobName: string }
  | { type: "started"; runId: string; executionId: string; workspaceId: string }
  | {
      type: "running";
      jobExecutions: Array<WorkflowJobExecutionInfo & { jobName?: string | undefined }>;
    };

/** **Beta:** This API may change in future releases. */
export type WorkflowJobRunExecution = WorkflowJobExecutionInfo & {
  /** Name of the workflow job it ran; absent for a wait */
  jobName?: string | undefined;
  /** What it logged; absent for a wait and for a job that could not be read */
  logs?: string | undefined;
  /** What it returned, as JSON text; absent for a wait and for a job that could not be read */
  result?: string | undefined;
};

/** **Beta:** This API may change in future releases. */
export interface WorkflowJobRunResult {
  runId: string;
  executionId: string;
  /** Workflow job the run started with */
  jobName: string;
  /** Whether the run succeeded */
  success: boolean;
  /** Logs of every job, each line marked with its job when there are several */
  logs: string;
  /** Result of the first job as JSON text; of the job that failed, when the run failed */
  result: string;
  /** Why the run failed */
  error?: string | undefined;
  /**
   * Every job the run ran and every wait it made; empty when the temporary workflow was removed
   * while the call was waiting
   */
  jobExecutions: WorkflowJobRunExecution[];
  /** Warnings the run reported, such as temporary resources left in place */
  warnings?: CLIWarning[] | undefined;
}

interface ExecuteWorkflowJobRunParams extends Omit<
  RunWorkflowJobAsTemporaryWorkflowOptions,
  "arg" | "pollIntervalMs" | "timeoutMs" | "onProgress"
> {
  /** Where the machine user name came from; an option when undefined */
  machineUserSource?: MachineUserInputSource | undefined;
  /** Argument of the job, labeled for messages */
  arg: FunctionArg | undefined;
  /** Poll interval in milliseconds */
  pollInterval: number;
  /** Longest wait in milliseconds */
  timeoutMs: number;
  /** Receives what happens while the job is run */
  report: (event: WorkflowJobRunProgressEvent) => void;
}

interface ExecutedWorkflowJobRun {
  result: ScriptWorkflowOutcome;
  started: StartedWorkflowRun;
  jobExecutions: WorkflowJobRunExecution[];
  /** Job the run started with, bundled */
  prepared: PreparedFunction;
  /** What the run registered */
  source: RunSource;
}

/**
 * Run a workflow job with the jobs it starts as a temporary workflow, without deploying, and wait
 * for the run, like `tailor workflow run`. The call prints no progress and handles no termination
 * signals; follow it with `onProgress` and stop waiting with `signal`. A job that fails is a result
 * with `success: false`, and a wait that runs out throws. A read-only profile is refused with
 * `PROFILE_READONLY`.
 *
 * The file and the files of the config are imported into this process, so a long-lived program that
 * has to see edits to them runs the call in a worker.
 *
 * **Beta:** This API may change in future releases.
 * @param options - File, job, argument, and the workspace to run in
 * @returns What the run did, with the logs of every job
 */
export async function runWorkflowJobAsTemporaryWorkflow(
  options: RunWorkflowJobAsTemporaryWorkflowOptions,
): Promise<WorkflowJobRunResult> {
  return await runWorkflowJobAsTemporaryWorkflowWith(defaultCliDeps, options);
}

/**
 * {@link runWorkflowJobAsTemporaryWorkflow} with the given Platform access.
 * @param deps - Platform access
 * @param options - File, job, argument, and the workspace to run in
 * @returns What the run did, with the logs of every job
 */
export async function runWorkflowJobAsTemporaryWorkflowWith(
  deps: CliDeps,
  options: RunWorkflowJobAsTemporaryWorkflowOptions,
): Promise<WorkflowJobRunResult> {
  const onProgress = guardProgressListener(options.onProgress);
  parseOptions(waitOptionsSchema, {
    pollIntervalMs: options.pollIntervalMs,
    timeoutMs: options.timeoutMs,
  });
  const pollInterval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
  assertPollInterval(pollInterval);
  assertWaitTimeout(timeoutMs);
  const arg = assertWorkflowArg(options.arg);
  await assertWritable({ profile: options.profile });
  return await withCollectedWarnings(async () => {
    const { result, started, jobExecutions, source } = await executeWorkflowJobRun(deps, {
      ...options,
      arg: arg === undefined ? undefined : { value: arg, label: "arg" },
      pollInterval,
      timeoutMs,
      report: onProgress,
    });
    return {
      runId: started.runId,
      executionId: started.executionId,
      jobName: source.mainJobName,
      success: result.success,
      logs: result.logs,
      result: result.result,
      ...(result.error === undefined ? {} : { error: result.error }),
      jobExecutions,
    };
  });
}

/**
 * Run a workflow job with the jobs it starts as a temporary workflow, and wait for it.
 * @param deps - Platform access
 * @param params - Run to make
 * @returns The outcome with what the run registered
 */
export async function executeWorkflowJobRun(
  deps: CliDeps,
  params: ExecuteWorkflowJobRunParams,
): Promise<ExecutedWorkflowJobRun> {
  const { signal, report } = params;
  signal?.throwIfAborted();
  const filePath = path.resolve(params.file);
  if (!fs.existsSync(filePath)) {
    throw CLIError({ code: "FILE_NOT_FOUND", message: `File not found: ${filePath}` });
  }

  const loaded = await untilAborted(loadConfigFile(params.configPath), signal);
  const config = configOf(loaded);
  const { plugins } = loaded;
  const { client, workspaceId, authNamespace, machineUser } = await withCallSignal(
    signal,
    async (call) => {
      const context = await loadOperatorWorkspaceContext(deps, {
        profile: params.profile,
        workspaceId: params.workspaceId,
        call,
      });
      const resolved = await resolveRunMachineUser({
        client: context.client,
        workspaceId: context.workspaceId,
        loaded,
        cliMachineUser: params.machineUser,
        cliMachineUserSource:
          params.machineUserSource ??
          resolveMachineUserInputSource(params.machineUser, [], { valueIsExplicit: true }),
        profile: params.profile,
      });
      return { ...context, ...resolved };
    },
  );
  assertJobSource({ filePath, job: params.job });
  const workflowRequired = (found?: string) =>
    CLIError({
      code: "WORKFLOW_RUN_WORKFLOW_REQUIRED",
      message: `${filePath} defines no workflow job${found === undefined ? "" : ` (found: ${found})`}.`,
      suggestion:
        "Export a workflow job created with createWorkflowJob; `tailor workflow scaffold` scaffolds one.",
      command: "workflow run",
    });
  const detected = await untilAborted(
    detectFunctionType({
      filePath,
      jobName: params.job,
      jobFlag: "--job (`job`)",
      useWorkflowMainJob: true,
    }),
    signal,
  ).catch((error: unknown) => {
    throw isCLIError(error) && error.code === "FUNCTION_TYPE_UNDETECTED"
      ? workflowRequired()
      : error;
  });
  if (detected.type !== "workflow-job") throw workflowRequired(detected.type);
  const target: FunctionRunTarget = {
    filePath,
    jobName: detected.name,
    config,
    kyselyTemporal: resolvePluginConfig(plugins, KyselyGeneratorID)?.temporal ?? false,
    kyselyDecimal: resolvePluginConfig(plugins, KyselyGeneratorID)?.decimal ?? false,
    client,
    workspaceId,
    authNamespace,
    machineUser,
  };
  const runId = createRunId(new Date(), createRunIdSuffix());
  report({ type: "bundling", jobName: detected.name });
  const bundled = await untilAborted(
    bundleWorkflowRunJobs({ target, runId, jobName: detected.name }),
    signal,
  );
  const main = assertDefined(
    bundled.jobs.find((job) => job.jobName === bundled.mainJobName),
    "main job missing from the bundle",
  );
  const prepared: PreparedFunction = {
    scriptName: workflowRunJobFunctionName(runId, main.jobName),
    bundledCode: main.code,
    functionType: "workflow-job",
    functionName: main.jobName,
    acceptsArg: true,
    sourceFiles: [filePath],
  };
  const source: RunSource = {
    mainJobName: bundled.mainJobName,
    jobs: bundled.jobs,
  };

  signal?.throwIfAborted();
  await withCallSignal(signal, (call) =>
    sweepBeforeRun({ client: call.bind(client), workspaceId, profile: params.profile }),
  );

  signal?.throwIfAborted();
  const started = await startWorkflowRun({
    ...source,
    client,
    workspaceId,
    profile: params.profile,
    runId,
    description: `tailor workflow run ${path.basename(filePath)}`,
    invoker: create(AuthInvokerSchema, {
      namespace: authNamespace,
      machineUserName: machineUser.name,
    }),
    arg: argumentToSend(prepared, params.arg),
    signal,
  });
  report({
    type: "started",
    runId: started.runId,
    executionId: started.executionId,
    workspaceId,
  });

  const hints = workflowRunHints({
    executionId: started.executionId,
    workspaceId,
    profile: params.profile,
  });
  const named = <Job extends WorkflowJobExecutionInfo>(job: Job) => {
    const jobName = job.kind.type === "jobFunction" ? started.jobNames[job.kind.name] : undefined;
    return { ...job, ...(jobName === undefined ? {} : { jobName }) };
  };
  let jobExecutions: WorkflowJobRunExecution[] = [];
  const outcome = await awaitWorkflowRun({
    client,
    workspaceId,
    profile: params.profile,
    started,
    pollInterval: params.pollInterval,
    timeoutMs: params.timeoutMs,
    signal,
    onActive: (active) => report({ type: "running", jobExecutions: active.map(named) }),
    onFinished: (finished) => {
      jobExecutions = finished.map(named);
    },
  });

  if (outcome.state === "timedOut") {
    throw CLIError({
      code: "WORKFLOW_RUN_WAIT_TIMEOUT",
      message: `Stopped waiting for run ${started.runId}; the run is still going.`,
      suggestion: `Read the outcome with ${hints.inspect}. Afterwards, ${hints.prune} removes the temporary resources.`,
      context: { runId: started.runId, executionId: started.executionId },
    });
  }

  if (outcome.state === "outcomeUnavailable") {
    throw CLIError({
      code: "WORKFLOW_RUN_OUTCOME_UNAVAILABLE",
      message: outcome.workflowRemoved
        ? `The temporary workflow of run ${started.runId} was removed, so its result could not be read: ${outcome.reason}`
        : `Run ${started.runId} finished, but its result could not be read: ${outcome.reason}`,
      suggestion: outcome.workflowRemoved
        ? "The jobs themselves run to their end, but the execution can no longer be read through the workflow."
        : `Read it with ${hints.inspect}. Afterwards, ${hints.prune} removes the temporary resources.`,
      context: { runId: started.runId, executionId: started.executionId },
    });
  }

  return { result: outcome.result, started, jobExecutions, prepared, source };
}

export type RunSource = {
  mainJobName: string;
  jobs: Array<{ jobName: string; code: string }>;
};

interface JobSourceParams {
  /** Absolute path of the file */
  filePath: string;
  /** `--job` value, when given */
  job: string | undefined;
}

/**
 * Refuse a pre-bundled file, which holds no workflow job source to run.
 * @param params - File and `--job`
 */
export function assertJobSource(params: JobSourceParams): void {
  if (!params.filePath.endsWith(".js")) return;
  throw CLIError({
    code: "WORKFLOW_RUN_BUNDLED_FILE",
    message: `${params.filePath} is a pre-bundled file, which holds no workflow job source to run${params.job === undefined ? "" : ` ("${params.job}")`}.`,
    suggestion: "Pass the TypeScript source (.ts) that exports the workflow job.",
    command: "workflow run",
  });
}
