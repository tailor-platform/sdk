import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { fetchPaged, isRequestFailure, type OperatorClient } from "#/cli/platform/client";
import {
  currentDeployLock,
  deployLockHeldMessage,
  deployLockHolder,
  type HeldDeployLock,
  withDeployLock,
  type WithDeployLockOptions,
} from "#/cli/platform/deploy-lock";
import { inheritedDeployLease } from "#/cli/platform/deploy-lock-lease";
import { sleep } from "#/cli/platform/wait-error";
import { fetchRemoteMigrationState } from "#/cli/tailordb/migrate/remote-state";
import { formatMigrationNumber } from "#/cli/tailordb/migrate/snapshot";
import {
  findActiveTemporaryWorkflowExecution,
  pollUntilTerminal,
} from "#/cli/workflow/temporary-workflow";
import { resourceTrn } from "./label";
import { deploySignal, followSignal } from "./signal";
import { MIGRATION_WORKFLOW_PREFIX } from "./tailordb/migration-workflow";
import type { DeployLockProgressEvent } from "./progress-events";

const POLL_INTERVAL_MS = 3_000;

/** Options of {@link withWorkspaceDeployLock}. */
export interface WorkspaceDeployLockOptions extends Omit<
  WithDeployLockOptions,
  "onWaiting" | "signal"
> {
  /** Client of the command, for its lookup of migration runs */
  client: OperatorClient;
  /**
   * TailorDB namespaces whose unfinished multi-step migration the command goes on with, so that it
   * waits for the migration's run however long it takes
   */
  resumedNamespaces?: readonly string[] | undefined;
  onWaiting?: ((wait: DeployLockProgressEvent) => void) | undefined;
}

type ActiveMigrationRun = { namespace: string; migrationNumber: number; executionId: string };

async function findActiveMigrationRuns(
  client: OperatorClient,
  workspaceId: string,
): Promise<ActiveMigrationRun[]> {
  const workflows = await fetchPaged(async (pageToken, pageSize) => {
    const response = await client.listWorkflows({ workspaceId, pageToken, pageSize });
    return [response.workflows, response.nextPageToken];
  });
  const runs = workflows.map(async ({ name }) => {
    const [, namespace, number] =
      new RegExp(`^${MIGRATION_WORKFLOW_PREFIX}(.+)--(\\d+)$`).exec(name) ?? [];
    if (namespace === undefined) return [];
    const execution = await findActiveTemporaryWorkflowExecution(client, workspaceId, name);
    return execution
      ? [{ namespace, migrationNumber: Number(number), executionId: execution.id }]
      : [];
  });
  return (await Promise.all(runs)).flat();
}

async function isResumedRun(
  options: WorkspaceDeployLockOptions,
  run: ActiveMigrationRun,
): Promise<boolean> {
  const { client, workspaceId, resumedNamespaces = [] } = options;
  if (!resumedNamespaces.includes(run.namespace)) return false;
  const { inProgress } = await fetchRemoteMigrationState(
    client,
    resourceTrn(workspaceId, "tailordb", run.namespace),
  );
  return (
    inProgress?.kind === "steps" &&
    inProgress.number === run.migrationNumber &&
    inProgress.executionId === run.executionId
  );
}

async function waitForMigrationRuns(
  options: WorkspaceDeployLockOptions,
  lock: HeldDeployLock,
): Promise<ReadonlySet<string>> {
  const { client, workspaceId, onWaiting } = options;
  const signal = deploySignal() ?? lock.signal;
  const reported = new Set<string>();
  const awaited = new Set<string>();
  for (;;) {
    const [run] = await findActiveMigrationRuns(client, workspaceId);
    if (!run) return awaited;
    const { namespace, migrationNumber, executionId } = run;
    const resumed = await isResumedRun(options, run);
    const left = lock.remainingWaitMs();
    if (!resumed && left <= 0) {
      throw CLIError({
        code: "MIGRATION_EXECUTION_ACTIVE",
        message: `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} has an execution that is still running (${executionId}).`,
        suggestion:
          "Wait for it to finish and run the command again, or make the command wait: `--lock-wait-timeout` on the command line, `lockWaitTimeout` in the programmatic API.",
        context: { namespace, migrationNumber, executionId },
      });
    }
    if (!reported.has(executionId)) {
      reported.add(executionId);
      onWaiting?.({ type: "waitingForMigrationRun", namespace, migrationNumber, executionId });
    }
    if (resumed) {
      await pollUntilTerminal({
        client,
        workspaceId,
        executionId,
        pollInterval: POLL_INTERVAL_MS,
        subject: "Migration",
        signal,
      });
      awaited.add(executionId);
    } else {
      await sleep(Math.min(left, POLL_INTERVAL_MS), signal);
    }
  }
}

/**
 * {@link withDeployLock} for a command that changes TailorDB tables: with the lock held, it also
 * makes sure that no migration run an earlier deploy left behind is still changing records. The
 * signal of the enclosing deploy or removal aborts when the lock is lost.
 * @param options - Workspace, what the run does, and what it waits for
 * @param run - The run, given the executions of `resumedNamespaces` it waited for
 * @returns What the run returns
 */
export async function withWorkspaceDeployLock<T>(
  options: WorkspaceDeployLockOptions,
  run: (awaitedMigrationRuns: ReadonlySet<string>) => Promise<T>,
): Promise<T> {
  const { deps, profile, workspaceId, operation, lockWaitTimeoutMs, onWaiting } = options;
  return await withDeployLock(
    {
      deps,
      profile,
      workspaceId,
      operation,
      lockWaitTimeoutMs,
      signal: deploySignal(),
      onWaiting: (holder) => onWaiting?.({ type: "waitingForDeployLock", workspaceId, holder }),
    },
    async (lock) => {
      followSignal(lock.signal);
      return await run(await waitForMigrationRuns(options, lock));
    },
  );
}

/**
 * Warn when another run holds the deploy lock, for a dry run, which does not take it.
 * @param client - Operator client
 * @param workspaceId - Workspace the dry run plans for
 */
export async function warnHeldDeployLock(
  client: OperatorClient,
  workspaceId: string,
): Promise<void> {
  const shared = currentDeployLock() ?? inheritedDeployLease();
  if (shared?.workspaceId === workspaceId) return;
  try {
    const { lock } = await client.getDeployLock({ workspaceId });
    if (!lock) return;
    const holder = deployLockHolder(lock);
    reportWarning({
      type: "deployLockHeld",
      message: `${deployLockHeldMessage(workspaceId, holder)} It may change what this plan shows.`,
      context: { workspaceId, holder },
    });
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    reportWarning({
      type: "deployLockUnknown",
      message: `Could not check whether another run holds the deploy lock of workspace ${workspaceId}: ${error.message}`,
      context: { workspaceId, error: error.message },
    });
  }
}
