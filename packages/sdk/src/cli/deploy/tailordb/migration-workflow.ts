/**
 * Migration execution via a temporary workflow
 *
 * Synchronous script execution is bound by the platform's 60s function
 * deadline. A migration is instead registered as a temporary workflow and
 * started asynchronously, so only the polling loop spans the migration's real
 * duration.
 *
 * The temporary function, job function, and workflow outlive a run that may
 * have written data: the deploy removes them once the migration's checkpoint
 * is committed or its in-progress record is cleared, so a record left behind
 * still names an execution that can be read. Every resource is labeled with
 * the app's ownership immediately, so a run interrupted before teardown stays
 * attributable, and the next run of the same migration reclaims the leftovers
 * before recreating them unless an execution of them is still running.
 */

import * as crypto from "node:crypto";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { CLIError, formatCommandHint } from "#/cli/errors/errors";
import { joinFunctionLogMessages } from "#/cli/function/function-execution";
import { withCallSignal } from "#/cli/platform/call-signal";
import { getOrNull, isRequestFailure } from "#/cli/platform/client";
import { formatWaitError, sleep } from "#/cli/platform/wait-error";
import {
  formatNamespaceMigrationHint,
  migrationSelectionArgs,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import {
  formatMigrationResolveHint,
  type MigrationResolution,
  SKIP_ONLY_UNREPEATABLE_STEPS,
} from "#/cli/tailordb/migrate/remote-state";
import { formatMigrationNumber } from "#/cli/tailordb/migrate/snapshot";
import { type InProgressMigration, type MigrationInProgress } from "#/cli/tailordb/migrate/types";
import { logger } from "#/cli/ui/logger";
import {
  createTemporaryWorkflow,
  findActiveTemporaryWorkflowExecution,
  isExecutionActive,
  isStartRefused,
  listTemporaryWorkflowExecutions,
  pollUntilTerminal as pollTemporaryWorkflowExecution,
  reclaimTemporaryWorkflow,
  teardownTemporaryWorkflow,
  uploadTemporaryFunction,
  findTemporaryWorkflowId,
} from "#/cli/workflow/temporary-workflow";
import { type DeployOwner, resourceTrn } from "../label";
import type { OperatorClient } from "#/cli/platform/client";
import type {
  CreatedTemporaryWorkflow,
  PollExecutionOptions,
  ReclaimTemporaryWorkflowParams,
} from "#/cli/workflow/temporary-workflow";
import type { AuthInvoker } from "@tailor-platform/tailor-proto/auth_resource_pb";
import type {
  WorkflowExecution,
  WorkflowJobExecution,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";

/** Poll interval while waiting for the migration workflow to finish. */
const POLL_INTERVAL_MS = 3000;

/** Rereads of a finished run's logs when the start of its script has not arrived yet. */
const START_LOG_REREADS = 2;

/**
 * Logged first by every job of a migration run. Platform statuses and start times report a job as
 * running well before its code starts, so this line is what tells that the script is running.
 */
export const MIGRATION_SCRIPT_STARTED_LOG = "[tailor-sdk] migration script started";

/** The deploy option that skips steps, named for `deploy()` and the CLI alike. */
const MIGRATION_SKIP_STEPS_OPTION = "`migrationSkipSteps` / `--migration-skip-steps`";

type RunState = "waiting" | "running" | "unknown";

/** Progress of a migration run as observed while waiting for it, timed with `performance.now()`. */
export type MigrationRunEvent =
  | { type: "waiting"; at: number }
  | { type: "running"; at: number }
  | { type: "unknown"; at: number }
  | { type: "polled"; at: number; execution: WorkflowExecution }
  | { type: "finished"; at: number; scriptStarted: boolean };

export interface LongRunningMigrationOptions {
  client: OperatorClient;
  workspaceId: string;
  /** Bundled migration script exporting `main`. */
  code: string;
  namespace: string;
  migrationNumber: number;
  invoker: AuthInvoker;
  /** Owner whose labels the migration's temporary resources carry. */
  owner: DeployOwner;
  /** Whether the migrating namespace is in maintenance mode. */
  maintenanceMode: boolean;
  /** Called once no other execution of the migration is active, before a new one is created. */
  onBeforeStart: () => Promise<void>;
  /** Called as soon as a new execution exists, before waiting on it. */
  onExecutionStarted: (executionId: string) => Promise<void>;
  pollIntervalMs?: number | undefined;
  /**
   * Called when no job is running the script (`waiting`, also when waiting starts), when a job is
   * (`running`), when a poll cannot tell (`unknown`), on every poll that finds the run active, and
   * when the run finished, with whether any job was seen running the script.
   */
  onRunEvent?: ((event: MigrationRunEvent) => void) | undefined;
  /**
   * Keeps a run from starting or resuming, and stops the waits for one that has; that run goes
   * on, so its outcome is then unknown.
   */
  signal?: AbortSignal | undefined;
}

export interface MainMigrationWorkflowOptions extends LongRunningMigrationOptions {
  /** Config and workspace selection of the deploy, kept in the commands its errors suggest. */
  commandContext: MigrationCommandContext;
}

export interface LongRunningMigrationResult {
  success: boolean;
  logs: string;
  error?: string | undefined;
}

const MIGRATION_SUBJECT = "migration";
const MIGRATION_LEFTOVER_NOTE =
  "It is labeled as owned by this app and can be removed by a later deploy.";

/**
 * Render the command that lists the runs of a migration, for an error suggestion.
 * @param namespace - TailorDB namespace
 * @param migrationNumber - Migration number
 * @param context - Workspace selection of the current run
 * @returns The command, as rendered by `formatCommandHint`
 */
export function formatMigrationExecutionsHint(
  namespace: string,
  migrationNumber: number,
  context: MigrationCommandContext,
): string {
  return formatCommandHint({
    command: "tailor",
    args: [
      "workflow",
      "executions",
      "--workflow-name",
      migrationWorkflowResourceName(namespace, migrationNumber),
      ...migrationSelectionArgs(context),
    ],
  });
}

/**
 * Upload the bundled migration script to the function registry, behind a line logging
 * {@link MIGRATION_SCRIPT_STARTED_LOG}.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Function registry name
 * @param code - Bundled script content
 * @param owner - Owner whose labels the resource carries
 * @param mode - Whether the function is new or replaces an existing one's content
 */
async function uploadMigrationFunction(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  code: string,
  owner: DeployOwner,
  mode: "create" | "update" = "create",
): Promise<void> {
  await uploadTemporaryFunction({
    client,
    workspaceId,
    name,
    code,
    owner,
    mode,
    description: "Temporary function for a TailorDB migration",
    prelude: `globalThis.console.log(${JSON.stringify(MIGRATION_SCRIPT_STARTED_LOG)});\n`,
  });
}

async function teardown(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  workflowId: string | undefined,
  jobFunctionNames: readonly string[] = [name],
): Promise<void> {
  await teardownTemporaryWorkflow({
    client,
    workspaceId,
    name,
    workflowId,
    jobFunctionNames,
    subject: MIGRATION_SUBJECT,
    leftoverNote: MIGRATION_LEFTOVER_NOTE,
  });
}

async function reclaimLeftovers(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  jobFunctionNames: readonly string[] = [name],
  removal: Pick<ReclaimTemporaryWorkflowParams, "signal" | "onRemoving"> = {},
): Promise<void> {
  await reclaimTemporaryWorkflow({
    client,
    workspaceId,
    name,
    jobFunctionNames,
    subject: MIGRATION_SUBJECT,
    leftoverNote: MIGRATION_LEFTOVER_NOTE,
    ...removal,
  });
}

interface CreateMigrationWorkflowParams {
  client: OperatorClient;
  workspaceId: string;
  /** Shared resource name; the workflow and its main job function use it. */
  name: string;
  /** Job functions to create on the uploaded function, the main one included. */
  jobFunctionNames: readonly string[];
  /** Owner whose labels the migration's temporary resources carry. */
  owner: DeployOwner;
  /** Extra labels for the workflow. */
  workflowLabels?: Record<string, string> | undefined;
}

async function createMigrationWorkflow(
  params: CreateMigrationWorkflowParams,
  created: CreatedTemporaryWorkflow,
): Promise<string> {
  return await createTemporaryWorkflow({ ...params, subject: MIGRATION_SUBJECT }, created);
}

async function pollUntilTerminal(
  client: OperatorClient,
  workspaceId: string,
  executionId: string,
  pollInterval: number,
  signal: AbortSignal | undefined,
  options: PollExecutionOptions = {},
): Promise<WorkflowExecution> {
  return await pollTemporaryWorkflowExecution({
    client,
    workspaceId,
    executionId,
    pollInterval,
    subject: "Migration",
    signal,
    options,
  });
}

/** What the names of all migration workflows start with. */
const MIGRATION_WORKFLOW_PREFIX = "tailordb-migration--";

/**
 * Build the shared resource name for a migration's temporary workflow resources.
 * The name is stable per migration so a retry reclaims an interrupted run's
 * leftovers rather than duplicating them.
 * @param namespace - TailorDB namespace
 * @param migrationNumber - Migration number
 * @returns Resource name
 */
export function migrationWorkflowResourceName(namespace: string, migrationNumber: number): string {
  return `${MIGRATION_WORKFLOW_PREFIX}${namespace}--${formatMigrationNumber(migrationNumber)}`;
}

/**
 * Read the migration that a workflow named by {@link migrationWorkflowResourceName} runs.
 * @param name - Workflow name
 * @returns The migration, or undefined for any other workflow
 */
export function parseMigrationWorkflowName(
  name: string,
): { namespace: string; migrationNumber: number } | undefined {
  const [, namespace, number] =
    new RegExp(`^${MIGRATION_WORKFLOW_PREFIX}(.+)--(\\d+)$`).exec(name) ?? [];
  return namespace === undefined ? undefined : { namespace, migrationNumber: Number(number) };
}

/**
 * Execute a migration script as a temporary workflow and wait for completion.
 *
 * Unlike synchronous script execution, only the start call is bound by the
 * request deadline; the migration itself runs as a workflow job. The temporary
 * resources of a run that started are left for the caller to remove.
 * @param {MainMigrationWorkflowOptions} options - Execution options
 * @returns {Promise<LongRunningMigrationResult>} Execution result
 */
export async function executeMigrationAsWorkflow(
  options: MainMigrationWorkflowOptions,
): Promise<LongRunningMigrationResult> {
  const { client, workspaceId, code, namespace, migrationNumber, invoker, owner } = options;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  const migrationLabel = `${namespace}/${formatMigrationNumber(migrationNumber)}`;
  const pollInterval = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  await assertNoActiveExecution(
    client,
    workspaceId,
    { namespace, migrationNumber },
    {
      active: (message, { executionId }) =>
        outcomeUnknownError(options, message, { executionId, recorded: false }),
      lookupFailed: (error) =>
        outcomeUnknownError(
          options,
          `Could not check for an earlier run of migration ${migrationLabel}: ${formatWaitError(error)}`,
          { cause: error, recorded: false },
        ),
    },
  );
  await reclaimLeftovers(client, workspaceId, name);
  await options.onBeforeStart();

  const created: CreatedTemporaryWorkflow = {};
  let workflowId: string;
  let executionIdsBeforeStart: ReadonlySet<string>;
  try {
    await uploadMigrationFunction(client, workspaceId, name, code, owner);
    workflowId = await createMigrationWorkflow(
      { client, workspaceId, name, jobFunctionNames: [name], owner },
      created,
    );
    executionIdsBeforeStart = new Set(
      (await listTemporaryWorkflowExecutions(client, workspaceId, name)).map(
        (execution) => execution.id,
      ),
    );
  } catch (error) {
    await teardown(client, workspaceId, name, created.workflowId);
    throw error;
  }

  let executionId: string;
  try {
    ({ executionId } = await withCallSignal(options.signal, (call) =>
      call.bind(client).startWorkflow({ workspaceId, workflowId, authInvoker: invoker }),
    ));
  } catch (error) {
    if (isStartRefused(error, options.signal)) {
      await teardown(client, workspaceId, name, workflowId);
      throw error;
    }
    let started: WorkflowExecution | undefined;
    let lookupFailure = "";
    try {
      started = await findStartedExecution(
        client,
        workspaceId,
        name,
        executionIdsBeforeStart,
        pollInterval,
        options.signal,
      );
    } catch (lookupError) {
      lookupFailure = `\nListing its executions failed: ${formatWaitError(lookupError)}`;
    }
    if (!started) {
      throw outcomeUnknownError(
        options,
        `Could not confirm whether migration ${migrationLabel} started: ${formatWaitError(error)}${lookupFailure}`,
        { cause: error, recorded: true },
      );
    }
    logger.debug(
      `Start of migration workflow '${name}' failed (${formatWaitError(error)}), ` +
        `but execution '${started.id}' was created; waiting for it.`,
    );
    executionId = started.id;
  }

  try {
    await options.onExecutionStarted(executionId);
  } catch (error) {
    throw outcomeUnknownError(
      options,
      `Could not record the run of migration ${migrationLabel}: ${formatWaitError(error)}`,
      { cause: error, executionId, recorded: true },
    );
  }

  try {
    return await waitForMigrationWorkflow(options, executionId);
  } catch (error) {
    throw outcomeUnknownError(
      options,
      `Lost track of migration ${migrationLabel} while it ran: ${formatWaitError(error)}`,
      { cause: error, executionId, recorded: true },
    );
  }
}

const START_LOOKUP_ATTEMPTS = 5;

/**
 * Look for the execution a start created although its response was lost. The
 * lookup is a read, so it is retried through every error but a refusal.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Shared resource name
 * @param executionIdsBeforeStart - Executions listed before the start, which it did not create
 * @param pollInterval - Wait between lookups in milliseconds
 * @param signal - Stops the lookups
 * @returns The newest execution that was not listed before the start, if one is listed
 */
async function findStartedExecution(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  executionIdsBeforeStart: ReadonlySet<string>,
  pollInterval: number,
  signal: AbortSignal | undefined,
): Promise<WorkflowExecution | undefined> {
  for (let attempt = 1; attempt <= START_LOOKUP_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(pollInterval, signal);
    try {
      const started = (await listTemporaryWorkflowExecutions(client, workspaceId, name)).find(
        (execution) => !executionIdsBeforeStart.has(execution.id),
      );
      if (started) return started;
    } catch (error) {
      if (attempt === START_LOOKUP_ATTEMPTS || isStartRefused(error)) throw error;
    }
  }
  return undefined;
}

interface OutcomeUnknownDetails {
  /** The failure that hid the outcome. */
  cause?: unknown;
  /** The execution whose outcome is unknown, when it is known. */
  executionId?: string | undefined;
  /** Whether the namespace records the run as in progress, which `migration resolve` settles. */
  recorded: boolean;
}

/**
 * Report a migration run whose outcome this deploy cannot know.
 * @param options - Execution options of the migration
 * @param message - What could not be confirmed
 * @param details - The failure that hid the outcome and the execution concerned
 * @returns Error asking the user to settle the migration by hand
 */
function outcomeUnknownError(
  options: MainMigrationWorkflowOptions,
  message: string,
  details: OutcomeUnknownDetails,
): Error {
  const { namespace, migrationNumber, commandContext } = options;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  const executionsHint = formatMigrationExecutionsHint(namespace, migrationNumber, commandContext);
  const syncHint = (checkpoint: number) =>
    formatNamespaceMigrationHint({
      ...commandContext,
      subcommand: ["sync", formatMigrationNumber(checkpoint)],
      namespace,
    });
  const resolveHint = (resolution: MigrationResolution) =>
    formatMigrationResolveHint(resolution, namespace, commandContext);
  const settle = details.recorded
    ? `If the execution succeeded, run ${resolveHint("complete")}; otherwise run ${resolveHint("rollback")}. ` +
      "Deploys stop before changing anything until then."
    : `If the execution succeeded, run ${syncHint(migrationNumber)}; otherwise run ${syncHint(migrationNumber - 1)}. ` +
      "Then deploy again. Do not deploy before running sync, even with `schemaCheck: false` / `--no-schema-check` to skip the drift check: " +
      "the deploy may run the `main` script again even if the execution succeeded.";
  return CLIError({
    code: "MIGRATION_OUTCOME_UNKNOWN",
    message,
    suggestion:
      `Run ${executionsHint} until its execution has finished or none is listed. ${settle}` +
      (options.maintenanceMode
        ? ` Until then, the tables of namespace '${namespace}' stay in maintenance mode.`
        : ""),
    context: {
      namespace,
      migrationNumber,
      workflowName: name,
      ...(details.executionId ? { executionId: details.executionId } : {}),
    },
    cause: details.cause,
  });
}

type ObserveRunParams = CollectJobOutcomesOptions & {
  onActive?: PollExecutionOptions["onActive"] | undefined;
};

/**
 * Whether a function execution has logged {@link MIGRATION_SCRIPT_STARTED_LOG}. A failed read
 * does not fail the run being observed.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param executionId - Function execution id
 * @param signal - Stops the read, rejecting with its reason
 * @returns Whether the start was logged, or undefined when the logs could not be read
 */
async function hasLoggedScriptStart(
  client: OperatorClient,
  workspaceId: string,
  executionId: string,
  signal: AbortSignal | undefined,
): Promise<boolean | undefined> {
  try {
    const { execution } = await client.getFunctionExecution(
      { workspaceId, executionId },
      { signal },
    );
    return execution?.logEntries.some((entry) => entry.message === MIGRATION_SCRIPT_STARTED_LOG);
  } catch (error) {
    signal?.throwIfAborted();
    logger.debug(
      `Could not read the logs of migration job execution '${executionId}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * Wait for a migration run to finish, reporting through `onRunEvent` whether a job is running the
 * script, and collect its jobs' outcomes.
 * @param options - Execution options
 * @param executionId - Workflow execution id
 * @param params - How to poll the run and read its jobs
 * @returns The execution in its terminal state and its jobs' outcomes
 */
async function observeRun(
  options: LongRunningMigrationOptions,
  executionId: string,
  params: ObserveRunParams,
): Promise<{ execution: WorkflowExecution; outcomes: JobOutcomes }> {
  const { client, workspaceId, onRunEvent } = options;
  const pollInterval = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const started = new Set<string>();
  let state: RunState = "waiting";
  const report = (next: RunState) => {
    if (next === state) return;
    state = next;
    onRunEvent?.({ type: next, at: performance.now() });
  };
  onRunEvent?.({ type: "waiting", at: performance.now() });

  const execution = await pollUntilTerminal(
    client,
    workspaceId,
    executionId,
    pollInterval,
    options.signal,
    {
      onPollFailed: () => report("unknown"),
      onActive: async (active) => {
        let next: RunState = "waiting";
        for (const job of active.jobExecutions) {
          if (job.status !== WorkflowJobExecution_Status.RUNNING || !params.runsScript(job))
            continue;
          const id = job.executionId;
          if (!started.has(id)) {
            const logged = id
              ? await hasLoggedScriptStart(client, workspaceId, id, options.signal)
              : undefined;
            if (logged) started.add(id);
            else if (logged === undefined) next = "unknown";
          }
          if (started.has(id)) {
            next = "running";
            break;
          }
        }
        report(next);
        onRunEvent?.({ type: "polled", at: performance.now(), execution: active });
        await params.onActive?.(active);
      },
    },
  );
  const finishedAt = performance.now();

  let outcomes = await collectJobOutcomes(client, workspaceId, execution, params);
  const startLogPending = () =>
    started.size === 0 &&
    !outcomes.scriptStarted &&
    execution.status === WorkflowExecution_Status.SUCCESS;
  for (let reread = 0; reread < START_LOG_REREADS && startLogPending(); reread++) {
    await sleep(Math.min(pollInterval, 1000), options.signal).catch(() => {});
    if (options.signal?.aborted) break;
    outcomes = await collectJobOutcomes(client, workspaceId, execution, params);
  }
  onRunEvent?.({
    type: "finished",
    at: finishedAt,
    scriptStarted: started.size > 0 || outcomes.scriptStarted,
  });
  return { execution, outcomes };
}

/**
 * Wait for a migration workflow execution to finish and report its result.
 * @param options - Execution options
 * @param executionId - Workflow execution id
 * @returns Execution result
 */
async function waitForMigrationWorkflow(
  options: LongRunningMigrationOptions,
  executionId: string,
): Promise<LongRunningMigrationResult> {
  const { execution, outcomes } = await observeRun(options, executionId, {
    runsScript: () => true,
  });
  if (execution.status === WorkflowExecution_Status.SUCCESS) {
    return { success: true, logs: outcomes.logs };
  }
  if (execution.status === WorkflowExecution_Status.CANCELED) {
    return {
      success: false,
      logs: outcomes.logs,
      error: "Migration workflow execution was canceled.",
    };
  }
  return { success: false, logs: outcomes.logs, error: extractFailureMessage(outcomes) };
}

interface JobOutcomes {
  logs: string;
  failures: string[];
  /** Whether a job running the script logged {@link MIGRATION_SCRIPT_STARTED_LOG}. */
  scriptStarted: boolean;
}

interface CollectJobOutcomesOptions {
  /** Prefix for a job's log lines, e.g. the step it ran. */
  labelJob?: ((job: WorkflowJobExecution) => string | undefined) | undefined;
  /** Whether a job's error or result can explain the failure. */
  reportsFailure?: ((job: WorkflowJobExecution) => boolean) | undefined;
  /** Whether a job runs the migration script itself, as opposed to orchestrating it. */
  runsScript: (job: WorkflowJobExecution) => boolean;
}

/**
 * Collect the logs and failure reasons of every job in a workflow execution.
 *
 * Workflow executions carry neither logs nor the error a job threw; both live
 * on the job's corresponding function execution.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param execution - Workflow execution to read jobs from
 * @param options - How to label and judge each job
 * @returns Concatenated job logs, the reasons the jobs failed, and whether the script started
 */
async function collectJobOutcomes(
  client: OperatorClient,
  workspaceId: string,
  execution: Pick<WorkflowExecution, "jobExecutions">,
  options: CollectJobOutcomesOptions,
): Promise<JobOutcomes> {
  const { labelJob = () => undefined, reportsFailure = () => true, runsScript } = options;
  const outcomes = await Promise.all(
    execution.jobExecutions.map(async (job) => {
      const label = labelJob(job);
      if (!job.executionId) return undefined;
      try {
        const { execution: functionExecution } = await client.getFunctionExecution({
          workspaceId,
          executionId: job.executionId,
        });
        if (!functionExecution) return undefined;
        // The script's own error is reported as structured error info, or as
        // the execution result; logs only carry what the script printed.
        const failure = reportsFailure(job)
          ? functionExecution.error?.message.trim() || functionExecution.result.trim() || ""
          : "";
        const scriptEntries = functionExecution.logEntries.filter(
          (entry) => entry.message !== MIGRATION_SCRIPT_STARTED_LOG,
        );
        const logs = joinFunctionLogMessages(scriptEntries);
        return {
          logs: label && logs ? prefixLines(logs, `[${label}] `) : logs,
          failure,
          scriptStarted:
            runsScript(job) && scriptEntries.length < functionExecution.logEntries.length,
        };
      } catch {
        return undefined;
      }
    }),
  );

  return {
    logs: outcomes
      .map((outcome) => outcome?.logs)
      .filter(Boolean)
      .join("\n"),
    failures: outcomes
      .map((outcome) => outcome?.failure)
      .filter((failure): failure is string => !!failure),
    scriptStarted: outcomes.some((outcome) => outcome?.scriptStarted),
  };
}

/**
 * Derive a failure message from the jobs' failure reasons, falling back to the
 * last log line mentioning an error and then to a generic message.
 * @param outcomes - Collected job logs and failure reasons
 * @returns Failure message
 */
function extractFailureMessage(outcomes: JobOutcomes): string {
  const failure = outcomes.failures.at(-1);
  if (failure) return failure;

  const lastErrorLine = outcomes.logs
    .split("\n")
    .filter((line) => /error/i.test(line))
    .at(-1);
  return lastErrorLine?.trim() || "Migration workflow execution failed.";
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

/** Label recording which step plan a temporary migration workflow was created for. */
const MIGRATION_PLAN_LABEL_KEY = "sdk-migration-plan";

/**
 * Name of the job function that runs one step of a multi-step migration.
 * @param name - Shared resource name of the migration
 * @returns Runner job function name
 */
export function migrationStepRunnerName(name: string): string {
  return `${name}--step`;
}

/**
 * Identify a step plan, so a failed run is only resumed by a deploy that
 * would start the steps in the same order.
 * @param order - Step names in execution order
 * @returns Label-safe fingerprint
 */
export function migrationPlanFingerprint(order: readonly string[]): string {
  const hash = crypto.createHash("sha256").update(JSON.stringify(order), "utf-8").digest("hex");
  return `p${hash.slice(0, 40)}`;
}

/** What an earlier deploy recorded for a multi-step migration in progress. */
export interface EarlierStepsRecord {
  /** The execution it started, when it got that far. */
  executionId?: string | undefined;
  /** Whether this deploy waited for that execution, so that its failure is the deploy's own. */
  awaited?: boolean | undefined;
}

export interface MigrationStepsWorkflowOptions extends LongRunningMigrationOptions {
  /** Step names in execution order. */
  order: readonly string[];
  /** Set when an earlier deploy left this migration partially applied. */
  inProgress?: EarlierStepsRecord | undefined;
  /**
   * Steps of the earlier run that are reported as done instead of run again.
   * Each must have succeeded in that run; see {@link assertSkippableSteps}.
   */
  skipSteps?: readonly string[] | undefined;
  /** Reports what happens to an earlier run, with what to do about it when there is something to do. */
  notify: (level: "info" | "warn", message: string, suggestion?: string) => void;
  /** Called while waiting, with the number of steps that have completed. */
  onStepsCompleted?: ((completedSteps: number, totalSteps: number) => void) | undefined;
  /** Called once the workflow an earlier run left has been looked up, before it is removed. */
  onRemovingLeftovers?: (() => void) | undefined;
}

export interface MigrationStepsWorkflowResult {
  success: boolean;
  logs: string;
  error?: string | undefined;
  executionId?: string | undefined;
  completedSteps: string[];
  failedSteps: string[];
  /** Whether any step may have committed: a job succeeded, or the outcome could not be observed. */
  stepsMayHaveCommitted: boolean;
  /** Whether the execution was observed in a final state, so no job of the run can still be writing. */
  runEnded?: boolean | undefined;
  /** Whether the run was canceled, so the next deploy runs every step again. */
  canceled?: boolean | undefined;
  /**
   * Whether the steps completed in an earlier run, which this deploy reused
   * without running them again.
   */
  reusedEarlierRun?: boolean | undefined;
}

interface StepOutcome {
  completed: string[];
  failed: string[];
}

function classifySteps(
  execution: WorkflowExecution,
  runnerName: string,
  order: readonly string[],
): StepOutcome {
  const statuses = new Map<number, Set<WorkflowJobExecution_Status>>();
  for (const job of execution.jobExecutions) {
    if (job.kind.case !== "jobFunction" || job.kind.value.name !== runnerName) continue;
    const index = job.position?.callIndex;
    if (index === undefined) continue;
    const seen = statuses.get(index) ?? new Set();
    seen.add(job.status);
    statuses.set(index, seen);
  }
  const completed = order.filter((_, index) =>
    statuses.get(index)?.has(WorkflowJobExecution_Status.SUCCESS),
  );
  const failed = order.filter((step, index) => {
    const seen = statuses.get(index);
    return (
      !completed.includes(step) &&
      (seen?.has(WorkflowJobExecution_Status.FAILED) ||
        seen?.has(WorkflowJobExecution_Status.CANCELED))
    );
  });
  return { completed, failed };
}

interface SucceededSteps {
  steps: string[];
  /** Succeeded step jobs whose result could not be read, so their step is not in `steps`. */
  unreadable: number;
}

async function readSucceededStepNames(
  client: OperatorClient,
  workspaceId: string,
  execution: WorkflowExecution | undefined,
  runnerName: string,
): Promise<SucceededSteps> {
  const succeeded = (execution?.jobExecutions ?? [])
    .filter(
      (job) =>
        job.kind.case === "jobFunction" &&
        job.kind.value.name === runnerName &&
        job.status === WorkflowJobExecution_Status.SUCCESS &&
        job.executionId,
    )
    .toSorted((a, b) => (a.position?.callIndex ?? 0) - (b.position?.callIndex ?? 0));
  const names = await Promise.all(
    succeeded.map(async (job) => {
      try {
        const { execution: functionExecution } = await client.getFunctionExecution({
          workspaceId,
          executionId: job.executionId,
        });
        const parsed: unknown = JSON.parse(functionExecution?.result ?? "");
        const step = (parsed as { step?: unknown } | null)?.step;
        return typeof step === "string" ? step : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return {
    steps: [...new Set(names.filter((name): name is string => name !== undefined))],
    unreadable: names.filter((name) => name === undefined).length,
  };
}

type SkipRejection = "unknown_step" | "no_earlier_run" | "not_succeeded" | "unverified";

const SKIP_REJECTION_REASONS: Record<SkipRejection, string> = {
  unknown_step: "is not a step of this migration",
  no_earlier_run: "cannot be checked because the migration's earlier run is no longer available",
  not_succeeded: "did not succeed in the earlier run",
  unverified: "could not be verified because the earlier run's step results could not be read",
};

export interface SkippableStepsOptions {
  client: OperatorClient;
  workspaceId: string;
  namespace: string;
  migrationNumber: number;
  /** Step names of the migration, in execution order. */
  order: readonly string[];
  /** What an earlier deploy recorded for this migration. */
  inProgress: EarlierStepsRecord;
  /** Steps the caller asked to skip. */
  requested: readonly string[];
  /** Config and workspace selection of the run, kept in the commands its errors suggest. */
  commandContext: MigrationCommandContext;
}

function skipSuggestion(succeededSteps: readonly string[], order: readonly string[]): string {
  const skippable = succeededSteps.filter((step) => order.includes(step));
  if (skippable.length > 0) {
    return `Skip only steps that succeeded in the earlier run and are still steps of this migration: ${skippable.join(", ")}.`;
  }
  if (succeededSteps.length > 0) {
    return `None of the steps that succeeded in the earlier run is still a step of this migration, so there is nothing to skip. Remove this migration's entries from ${MIGRATION_SKIP_STEPS_OPTION}.`;
  }
  return `Skipping applies only to a migration that an earlier deploy left partially applied, and only to its steps that succeeded. Remove this migration's entries from ${MIGRATION_SKIP_STEPS_OPTION}.`;
}

/**
 * Say how to keep the steps of a migration in progress from running again when its earlier run is
 * gone, so the next deploy runs every step again.
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 * @returns The advice, as one sentence
 */
export function keepStepsFromRunningAgainAdvice(
  namespace: string,
  context: MigrationCommandContext,
): string {
  return (
    "To keep a step that is not safe to run twice from running again, apply what the steps that have not completed do yourself (for example with `tailor query --engine sql`), " +
    `then run ${formatMigrationResolveHint("complete", namespace, context)} instead of deploying.`
  );
}

/**
 * Say how to keep completed steps from running again when a deploy runs every step again.
 * @param steps - Completed steps that would run again
 * @param skipSteps - The `--migration-skip-steps` value that skips them
 * @returns The advice
 */
export function skipCompletedStepsAdvice(steps: readonly string[], skipSteps: string): string {
  return `To keep ${steps.join(", ")} from running again, pass ${skipSteps} as ${MIGRATION_SKIP_STEPS_OPTION} when you deploy. ${SKIP_ONLY_UNREPEATABLE_STEPS}`;
}

/**
 * Reject a request to skip steps that did not succeed in the migration's
 * earlier run, before anything of the migration runs.
 * @param options - The requested steps and where the earlier run is recorded
 */
export async function assertSkippableSteps(options: SkippableStepsOptions): Promise<void> {
  const { client, workspaceId, namespace, migrationNumber, order, inProgress, requested } = options;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  const execution = await findRecordedExecution(client, workspaceId, name, inProgress.executionId);
  const { steps: succeededSteps, unreadable } = execution
    ? await readSucceededStepNames(client, workspaceId, execution, migrationStepRunnerName(name))
    : { steps: [], unreadable: 0 };
  const invalid = requested.flatMap((step) => {
    const reason: SkipRejection | undefined = !order.includes(step)
      ? "unknown_step"
      : !execution
        ? "no_earlier_run"
        : !succeededSteps.includes(step)
          ? unreadable > 0
            ? "unverified"
            : "not_succeeded"
          : undefined;
    return reason ? [{ step, reason }] : [];
  });
  if (invalid.length === 0) return;
  const migrationLabel = `${namespace}/${formatMigrationNumber(migrationNumber)}`;
  const onlyUnverified = invalid.every(({ reason }) => reason === "unverified");
  throw CLIError({
    code: onlyUnverified ? "MIGRATION_SKIP_STEPS_UNVERIFIED" : "MIGRATION_SKIP_STEPS_INVALID",
    message:
      `Cannot skip steps of migration ${migrationLabel}: ` +
      invalid.map(({ step, reason }) => `'${step}' ${SKIP_REJECTION_REASONS[reason]}`).join("; ") +
      ".",
    suggestion: onlyUnverified
      ? "Run the command again to retry reading the earlier run; if it keeps failing, check connectivity to the platform."
      : execution
        ? skipSuggestion(succeededSteps, order)
        : `Remove this migration's entries from ${MIGRATION_SKIP_STEPS_OPTION}: the next deploy runs every step again. ` +
          keepStepsFromRunningAgainAdvice(namespace, options.commandContext),
    context: {
      namespace,
      migrationNumber,
      requested: [...requested],
      invalid,
      succeededSteps,
      unreadableSteps: unreadable,
    },
  });
}

interface RerunDescriptionParams {
  migrationLabel: string;
  namespace: string;
  reason: string;
  succeeded: SucceededSteps;
  order: readonly string[];
  skipped: readonly string[];
}

interface RerunDescription {
  message: string;
  suggestion: string;
  /** Succeeded steps that run again and are still steps of the migration. */
  rerunSteps: string[];
  /** The `--migration-skip-steps` value that skips `rerunSteps` too. */
  skipSteps: string;
}

function describeRerun(params: RerunDescriptionParams): RerunDescription {
  const { migrationLabel, namespace, reason, succeeded, order, skipped } = params;
  const base = `Migration ${migrationLabel} cannot be resumed because ${reason}`;
  const unlisted =
    succeeded.unreadable > 0
      ? ` The results of ${succeeded.unreadable} succeeded step job${succeeded.unreadable === 1 ? "" : "s"} could not be read, so steps that succeeded may be missing from this list.`
      : "";
  const missingSteps = succeeded.steps.filter((step) => !order.includes(step));
  const missing =
    missingSteps.length > 0
      ? ` Already succeeded, but no longer steps of this migration: ${missingSteps.join(", ")}. A renamed step runs again and cannot be skipped unless you give it its earlier name back.`
      : "";
  const rerunSteps = succeeded.steps.filter(
    (step) => order.includes(step) && !skipped.includes(step),
  );
  const skipSteps = [...skipped, ...rerunSteps].map((step) => `${namespace}/${step}`).join(",");
  const described = { rerunSteps, skipSteps };
  if (skipped.length > 0) {
    const stillRunning =
      rerunSteps.length > 0
        ? ` ${rerunSteps.join(", ")} already succeeded but ${rerunSteps.length === 1 ? "runs" : "run"} again.`
        : "";
    return {
      ...described,
      message: `${base}; its steps run again, skipping ${skipped.join(", ")}.${stillRunning}${missing}${unlisted}`,
      suggestion:
        "Every other step runs again, so each must be safe to run twice. " +
        (rerunSteps.length > 0
          ? `To skip ${rerunSteps.join(", ")} as well when a deploy runs every step again, pass ${skipSteps} as ${MIGRATION_SKIP_STEPS_OPTION}. `
          : "") +
        SKIP_ONLY_UNREPEATABLE_STEPS,
    };
  }
  const including =
    rerunSteps.length > 0 ? `, including ${rerunSteps.join(", ")}, which already succeeded` : "";
  const message = `${base}; every step runs again${including}.${missing}${unlisted}`;
  if (rerunSteps.length === 0) {
    return {
      ...described,
      message,
      suggestion:
        "A step that had already committed would run a second time, so each step must be safe to run twice.",
    };
  }
  return {
    ...described,
    message,
    suggestion:
      "A step that is not safe to run twice breaks on its second run, and this deploy starts the run without waiting. " +
      `To skip succeeded steps when a deploy runs every step of a migration in progress again, pass ${skipSteps} as ${MIGRATION_SKIP_STEPS_OPTION}. ${SKIP_ONLY_UNREPEATABLE_STEPS}`,
  };
}

/** A run of a migration, as an error's context names it. */
export type MigrationRun = {
  namespace: string;
  migrationNumber: number;
  executionId?: string | undefined;
};

interface ActiveExecutionErrors {
  /** Builds the error refusing an execution that is still running. */
  active: (message: string, run: MigrationRun) => Error;
  /** Builds the error for a failed listing; the listing's own error is thrown when omitted. */
  lookupFailed?: ((error: unknown) => Error) | undefined;
}

const EXECUTION_ACTIVE_ERRORS: ActiveExecutionErrors = {
  active: (message, run) =>
    CLIError({
      code: "MIGRATION_EXECUTION_ACTIVE",
      message,
      suggestion:
        "Wait for it to finish, or check that no other deploy is running against this workspace, then deploy again.",
      context: run,
    }),
};

async function assertNoActiveExecution(
  client: OperatorClient,
  workspaceId: string,
  migration: Pick<MigrationRun, "namespace" | "migrationNumber">,
  errors: ActiveExecutionErrors = EXECUTION_ACTIVE_ERRORS,
): Promise<void> {
  const { namespace, migrationNumber } = migration;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  let active: WorkflowExecution | undefined;
  try {
    active = await findActiveTemporaryWorkflowExecution(client, workspaceId, name);
  } catch (error) {
    throw errors.lookupFailed?.(error) ?? error;
  }
  if (active) {
    throw errors.active(
      `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} has an execution that is still running (${active.id}).`,
      { namespace, migrationNumber, executionId: active.id },
    );
  }
}

/**
 * Refuse a command while a run of the migration it would settle or rewrite is still executing.
 * @param message - Which run is still executing
 * @param run - The run
 * @returns Error asking to run the command again once the run finished
 */
export function retryCommandActiveError(message: string, run: MigrationRun): Error {
  return CLIError({
    code: "MIGRATION_EXECUTION_ACTIVE",
    message,
    suggestion: "Wait for it to finish, then run the command again.",
    context: run,
  });
}

const RETRY_COMMAND_ACTIVE_ERRORS: ActiveExecutionErrors = { active: retryCommandActiveError };

/**
 * Refuse to go on while a run of a multi-step migration is still executing, so a
 * command that rewrites the schema does not race the steps that run server-side.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 * @param migrationNumber - Migration whose runs are checked
 */
export async function assertNoActiveMigrationExecution(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  migrationNumber: number,
): Promise<void> {
  await assertNoActiveExecution(
    client,
    workspaceId,
    { namespace, migrationNumber },
    RETRY_COMMAND_ACTIVE_ERRORS,
  );
}

async function findRecordedExecution(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  executionId: string | undefined,
): Promise<WorkflowExecution | undefined> {
  if (executionId === undefined) {
    return (await listTemporaryWorkflowExecutions(client, workspaceId, name))[0];
  }
  const response = await getOrNull(() => client.getWorkflowExecution({ workspaceId, executionId }));
  return response?.execution;
}

/** How the run an in-progress record names stands, as far as the platform reports it. */
export type MigrationRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "canceled"
  | "not_started"
  | "unknown";

/**
 * Read how the run an in-progress record names stands. A run that cannot be read is reported as
 * unknown rather than failing the caller.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 * @param record - The in-progress record
 * @returns Status of the run
 */
export async function readMigrationRunStatus(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  record: MigrationInProgress,
): Promise<MigrationRunStatus> {
  const name = migrationWorkflowResourceName(namespace, record.number);
  try {
    const execution = await findRecordedExecution(client, workspaceId, name, record.executionId);
    if (execution) {
      if (isExecutionActive(execution)) return "running";
      if (execution.status === WorkflowExecution_Status.SUCCESS) return "succeeded";
      return execution.status === WorkflowExecution_Status.CANCELED ? "canceled" : "failed";
    }
    return record.executionId === undefined ? "not_started" : "unknown";
  } catch (error) {
    logger.debug(
      `Could not read the run of migration ${namespace}/${formatMigrationNumber(record.number)}: ${formatWaitError(error)}`,
    );
    return "unknown";
  }
}

/**
 * The way to settle a recorded `main` run that fits how it stands.
 * @param status - Status of the run
 * @returns The resolution, or undefined while the run is running or its outcome cannot be read
 */
export function settlingResolution(status: MigrationRunStatus): MigrationResolution | undefined {
  if (status === "succeeded") return "complete";
  if (status === "running" || status === "unknown") return undefined;
  return "rollback";
}

async function readWorkflowPlan(
  client: OperatorClient,
  workspaceId: string,
  name: string,
): Promise<string | undefined> {
  const response = await getOrNull(() =>
    client.getMetadata({ trn: resourceTrn(workspaceId, "workflow", name) }),
  );
  return response?.metadata?.labels[MIGRATION_PLAN_LABEL_KEY];
}

function stepJobOptions(
  runnerName: string,
  order: readonly string[],
): Required<CollectJobOutcomesOptions> {
  const runsScript = (job: WorkflowJobExecution) =>
    job.kind.case === "jobFunction" && job.kind.value.name === runnerName;
  return {
    runsScript,
    labelJob: (job) => {
      if (!runsScript(job)) return undefined;
      const index = job.position?.callIndex;
      return index === undefined ? undefined : order[index];
    },
    reportsFailure: (job) =>
      job.status === WorkflowJobExecution_Status.FAILED ||
      job.status === WorkflowJobExecution_Status.CANCELED,
  };
}

async function readStepError(
  client: OperatorClient,
  workspaceId: string,
  execution: WorkflowExecution,
  runnerName: string,
  order: readonly string[],
  step: string,
): Promise<string | undefined> {
  const options = stepJobOptions(runnerName, order);
  const jobExecutions = execution.jobExecutions.filter((job) => options.labelJob(job) === step);
  const outcomes = await collectJobOutcomes(client, workspaceId, { jobExecutions }, options);
  return outcomes.failures.at(-1);
}

async function summarizeSteps(
  client: OperatorClient,
  workspaceId: string,
  execution: WorkflowExecution,
  runnerName: string,
  order: readonly string[],
  outcomes?: JobOutcomes,
): Promise<MigrationStepsWorkflowResult> {
  const steps = classifySteps(execution, runnerName, order);
  const jobOutcomes =
    outcomes ??
    (await collectJobOutcomes(client, workspaceId, execution, stepJobOptions(runnerName, order)));
  const base = {
    logs: jobOutcomes.logs,
    executionId: execution.id,
    completedSteps: steps.completed,
    failedSteps: steps.failed,
    stepsMayHaveCommitted: execution.jobExecutions.some(
      (job) => job.status === WorkflowJobExecution_Status.SUCCESS,
    ),
    runEnded: true,
  };
  if (execution.status === WorkflowExecution_Status.SUCCESS) return { success: true, ...base };
  if (execution.status === WorkflowExecution_Status.CANCELED) {
    return {
      success: false,
      error: "Migration workflow execution was canceled.",
      canceled: true,
      ...base,
    };
  }
  return { success: false, error: extractFailureMessage(jobOutcomes), ...base };
}

async function waitForSteps(
  options: MigrationStepsWorkflowOptions,
  executionId: string,
): Promise<MigrationStepsWorkflowResult> {
  const { client, workspaceId, order } = options;
  const runnerName = migrationStepRunnerName(
    migrationWorkflowResourceName(options.namespace, options.migrationNumber),
  );
  try {
    const { execution, outcomes } = await observeRun(options, executionId, {
      ...stepJobOptions(runnerName, order),
      onActive: (active) =>
        options.onStepsCompleted?.(
          classifySteps(active, runnerName, order).completed.length,
          order.length,
        ),
    });
    return await summarizeSteps(client, workspaceId, execution, runnerName, order, outcomes);
  } catch (error) {
    return {
      success: false,
      logs: "",
      error: `Lost track of migration workflow execution '${executionId}': ${formatWaitError(error)}`,
      executionId,
      completedSteps: [],
      failedSteps: [],
      stepsMayHaveCommitted: true,
      runEnded: false,
    };
  }
}

type EarlierStepsRun = {
  /** Whether the run executed the same steps in the same order. */
  planUnchanged: boolean;
  /** Why the run cannot be resumed, for a deploy that runs every step again. */
  rerunReason: string;
} & (
  | { next: "wait" | "reuse" | "resume" | "fail"; execution: WorkflowExecution }
  | { next: "rerun"; execution: WorkflowExecution | undefined }
);

async function readEarlierStepsRun(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  earlier: EarlierStepsRecord,
  order: readonly string[],
): Promise<EarlierStepsRun> {
  const { executionId, awaited = false } = earlier;
  const execution = await findRecordedExecution(client, workspaceId, name, executionId);
  const workflowId = await findTemporaryWorkflowId(client, workspaceId, name);
  const planUnchanged =
    workflowId !== undefined &&
    (await readWorkflowPlan(client, workspaceId, name)) === migrationPlanFingerprint(order);
  const rerunReason =
    !execution && executionId === undefined
      ? "no run of it is recorded, so it may not have started"
      : !execution || workflowId === undefined
        ? "its earlier run is no longer available"
        : execution.status === WorkflowExecution_Status.CANCELED
          ? "its earlier run was canceled"
          : "its steps changed since its earlier run";
  const run = { planUnchanged, rerunReason };
  if (execution && isExecutionActive(execution)) return { ...run, next: "wait", execution };
  if (execution && planUnchanged) {
    if (execution.status === WorkflowExecution_Status.SUCCESS) {
      return { ...run, next: "reuse", execution };
    }
    if (awaited) return { ...run, next: "fail", execution };
    if (execution.status === WorkflowExecution_Status.FAILED) {
      return { ...run, next: "resume", execution };
    }
  }
  return { ...run, next: "rerun", execution };
}

/**
 * Read how the run of a multi-step migration that this deploy waited for ended without completing it.
 * @param options - The migration and where its earlier run is recorded
 * @returns What the run left, or undefined when it succeeded, is active, or ran other steps
 */
export async function readUnsuccessfulStepsRun(
  options: Omit<SkippableStepsOptions, "requested" | "commandContext">,
): Promise<MigrationStepsWorkflowResult | undefined> {
  const { client, workspaceId, namespace, migrationNumber, order, inProgress } = options;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  const { next, execution } = await readEarlierStepsRun(
    client,
    workspaceId,
    name,
    inProgress,
    order,
  );
  if (next !== "fail") return undefined;
  return await summarizeSteps(client, workspaceId, execution, migrationStepRunnerName(name), order);
}

/**
 * Tell what the next deploy does with a multi-step migration in progress, by the decision the
 * deploy itself takes. Only reads; a run that cannot be read is reported as unknown.
 * @param options - The migration, where its earlier run is recorded, and the requested skips
 * @returns What the next deploy does, with what to do about it
 */
export async function readStepsOnNextDeploy(
  options: SkippableStepsOptions,
): Promise<InProgressMigration> {
  const { client, workspaceId, namespace, migrationNumber, order } = options;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  const runnerName = migrationStepRunnerName(name);
  const migrationLabel = `${namespace}/${formatMigrationNumber(migrationNumber)}`;
  const migration = { namespace, migrationNumber };
  const statusHint = formatNamespaceMigrationHint({
    subcommand: ["status"],
    namespace,
    ...options.commandContext,
  });
  try {
    const earlier = await readEarlierStepsRun(client, workspaceId, name, options.inProgress, order);
    const { next, execution } = earlier;
    if (next === "fail") {
      return {
        ...migration,
        nextDeploy: "wait",
        message: `The run of migration ${migrationLabel} that an earlier deploy started did not succeed, so the deploy rolls the migration back and stops.`,
      };
    }
    if (next === "resume" || next === "reuse") {
      const { completed } = classifySteps(execution, runnerName, order);
      const resumesAt = order.find((step) => !completed.includes(step));
      const error =
        resumesAt &&
        (await readStepError(client, workspaceId, execution, runnerName, order, resumesAt));
      const done =
        completed.length > 0 ? ` Completed, not run again: ${completed.join(", ")}.` : "";
      const inProgress = `Migration ${migrationLabel} is in progress`;
      return {
        ...migration,
        nextDeploy: "resume",
        completedSteps: completed,
        resumesAt,
        error,
        message: resumesAt
          ? `${inProgress} and resumes at ${resumesAt}.${done}` +
            (error ? ` ${resumesAt} failed in the earlier run: ${error}` : "")
          : `${inProgress}, and every step completed in the earlier run. A deploy finishes the migration without running one again.`,
      };
    }
    const running = `Migration ${migrationLabel} is still running from an earlier deploy, and a deploy waits for that run first.`;
    if (next === "wait" && earlier.planUnchanged) {
      return {
        ...migration,
        nextDeploy: "wait",
        message: `${running} The deploy finishes the migration if that run succeeds, and stops if it fails or is canceled, after rolling the migration back when migrate.ts exports \`onFailure = "rollback"\`.`,
      };
    }
    const succeeded = await readSucceededStepNames(client, workspaceId, execution, runnerName);
    const { steps: completedSteps } = succeeded;
    const skipped = options.requested.filter(
      (step) => order.includes(step) && completedSteps.includes(step),
    );
    const rerun = describeRerun({
      migrationLabel,
      namespace,
      reason: earlier.rerunReason,
      succeeded,
      order,
      skipped,
    });
    if (next === "wait") {
      return {
        ...migration,
        nextDeploy: "rerun",
        completedSteps,
        message: `${running} ${rerun.message}`,
        suggestion: `Steps can still complete in that run, and one missing from this list would run twice. Before you deploy, wait until the run has ended, then run ${statusHint}, which names every completed step and how to skip it.`,
      };
    }
    const skippable = rerun.rerunSteps.length > 0;
    return {
      ...migration,
      nextDeploy: "rerun",
      ...(execution && { completedSteps }),
      ...(execution && succeeded.unreadable === 0 && { rerunSteps: rerun.rerunSteps }),
      ...(skippable &&
        succeeded.unreadable === 0 && { migrationSkipSteps: [...skipped, ...rerun.rerunSteps] }),
      message: rerun.message,
      suggestion: skippable
        ? skipCompletedStepsAdvice(rerun.rerunSteps, rerun.skipSteps)
        : execution
          ? rerun.suggestion
          : keepStepsFromRunningAgainAdvice(namespace, options.commandContext),
    };
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    return {
      ...migration,
      nextDeploy: "unknown",
      message: `Migration ${migrationLabel} is in progress, but its earlier run could not be read: ${formatWaitError(error)}`,
      suggestion: `Check again with ${statusHint} before you deploy: a deploy runs completed steps again when you added, removed, renamed, or reordered steps, or when the earlier run was canceled or is no longer available.`,
    };
  }
}

/**
 * Execute a multi-step migration as a temporary workflow and wait for it.
 *
 * Each step commits separately, so the temporary resources outlive a failed
 * run: the next deploy resumes that run from its failed step. They are only
 * removed here when nothing ran; otherwise the caller removes them once the
 * migration's checkpoint is committed.
 * @param options - Execution options
 * @returns Execution result with per-step outcomes
 */
export async function executeMigrationStepsAsWorkflow(
  options: MigrationStepsWorkflowOptions,
): Promise<MigrationStepsWorkflowResult> {
  const { client, workspaceId, code, namespace, migrationNumber, invoker, owner, order } = options;
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  const runnerName = migrationStepRunnerName(name);
  const jobFunctionNames = [runnerName, name];
  const migrationLabel = `${namespace}/${formatMigrationNumber(migrationNumber)}`;
  const plan = migrationPlanFingerprint(order);
  const { notify } = options;

  let rerunNotice: { message: string; suggestion: string } | undefined;
  if (options.inProgress) {
    const { next, execution, planUnchanged, rerunReason } = await readEarlierStepsRun(
      client,
      workspaceId,
      name,
      options.inProgress,
      order,
    );
    if (next === "fail") {
      return await summarizeSteps(client, workspaceId, execution, runnerName, order);
    }
    if (next === "reuse") {
      return {
        ...(await summarizeSteps(client, workspaceId, execution, runnerName, order)),
        reusedEarlierRun: true,
      };
    }
    if (next === "resume") {
      await uploadMigrationFunction(client, workspaceId, name, code, owner, "update");
      await withCallSignal(options.signal, (call) =>
        call.bind(client).resumeWorkflowExecution({ workspaceId, executionId: execution.id }),
      );
      notify(
        "info",
        `Resuming migration ${migrationLabel} from the steps that have not completed.`,
      );
      return await waitForSteps(options, execution.id);
    }
    let latest = execution;
    if (next === "wait") {
      notify(
        "info",
        `Migration ${migrationLabel} is still running from an earlier deploy; waiting.`,
      );
      const earlier = await waitForSteps(options, execution.id);
      if (planUnchanged || earlier.runEnded === false) return earlier;
      latest = await findRecordedExecution(client, workspaceId, name, execution.id);
    }
    rerunNotice = describeRerun({
      migrationLabel,
      namespace,
      reason: rerunReason,
      succeeded: await readSucceededStepNames(client, workspaceId, latest, runnerName),
      order,
      skipped: options.skipSteps ?? [],
    });
  }

  await assertNoActiveExecution(client, workspaceId, options);
  options.signal?.throwIfAborted();
  if (rerunNotice) notify("warn", rerunNotice.message, rerunNotice.suggestion);
  await options.onBeforeStart();
  await reclaimLeftovers(client, workspaceId, name, jobFunctionNames, {
    signal: options.signal,
    onRemoving: options.onRemovingLeftovers,
  });

  const created: CreatedTemporaryWorkflow = {};
  let workflowId: string;
  try {
    await uploadMigrationFunction(client, workspaceId, name, code, owner);
    workflowId = await createMigrationWorkflow(
      {
        client,
        workspaceId,
        name,
        jobFunctionNames,
        owner,
        workflowLabels: { [MIGRATION_PLAN_LABEL_KEY]: plan },
      },
      created,
    );
  } catch (error) {
    await teardown(client, workspaceId, name, created.workflowId, jobFunctionNames);
    throw error;
  }

  let executionId: string;
  try {
    ({ executionId } = await withCallSignal(options.signal, (call) =>
      call.bind(client).startWorkflow({ workspaceId, workflowId, authInvoker: invoker }),
    ));
  } catch (error) {
    if (!isStartRefused(error, options.signal)) {
      throw CLIError({
        code: "MIGRATION_START_UNCONFIRMED",
        message: `Could not confirm whether migration ${migrationLabel} started: ${
          error instanceof Error ? error.message : String(error)
        }`,
        suggestion:
          "Deploy again; the next deploy checks whether the migration started and continues from what it finds.",
        cause: error,
      });
    }
    await teardown(client, workspaceId, name, workflowId, jobFunctionNames);
    throw error;
  }

  await options.onExecutionStarted(executionId);
  const result = await waitForSteps(options, executionId);
  if (!result.success && !result.stepsMayHaveCommitted && !options.inProgress) {
    await teardown(client, workspaceId, name, created.workflowId, jobFunctionNames);
  }
  return result;
}

/**
 * Remove the temporary resources of a multi-step migration once its
 * checkpoint is committed. Best effort, like the teardown after a run.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param namespace - TailorDB namespace
 * @param migrationNumber - Migration number
 */
export async function removeMigrationWorkflowResources(
  client: OperatorClient,
  workspaceId: string,
  namespace: string,
  migrationNumber: number,
): Promise<void> {
  const name = migrationWorkflowResourceName(namespace, migrationNumber);
  await reclaimLeftovers(client, workspaceId, name, [name, migrationStepRunnerName(name)]);
}
