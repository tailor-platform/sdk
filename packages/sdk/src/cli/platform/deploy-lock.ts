import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { durationMs, type Timestamp, timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import * as path from "pathe";
import { z } from "zod";
import { recoveryContextArgs } from "#/cli/args/args";
import { readStringEnv } from "#/cli/args/env-vars";
import { parseOptions } from "#/cli/args/parse-options";
import { withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, errorSummary, internalError, toError } from "#/cli/errors/errors";
import { type DeployLockHolder, reportWarning } from "#/cli/errors/warnings";
import { logger, plainRedacted } from "#/cli/ui/logger";
import { isRequestFailure, type OperatorClient } from "./client";
import { loadAccessToken } from "./context";
import {
  createDeployLease,
  deadlineAfter,
  type DeployLease,
  deployLockLostError,
  inheritedDeployLease,
  isDeployLockLost,
  type LeaseDeadline,
  markDeployLockTokenIssued,
  msUntil,
  runWithDeployLease,
  writeLeaseDeadline,
} from "./deploy-lock-lease";
import { type CliDeps, defaultCliDeps } from "./deps";
import { sleep } from "./wait-error";
import type { DeployLock } from "@tailor-platform/tailor-proto/deploy_lock_resource_pb";

const CALL_TIMEOUT_MS = 10_000;
const ACQUIRE_INTERVAL_MS = 2_000;
const RENEW_RETRY_INTERVAL_MS = 2_000;
const STOPPED_RUN_GRACE_MS = 6_000;

/** Options of {@link withDeployLock}. */
export interface WithDeployLockOptions {
  /** Platform access; that of the CLI when undefined */
  deps?: CliDeps | undefined;
  /** Profile whose login takes the lock */
  profile?: string | undefined;
  workspaceId: string;
  /** What the run does, shown to those who find the lock held: the command without `tailor` */
  operation: string;
  /** How long to wait for a lock another run holds (default 0) */
  lockWaitTimeoutMs?: number | undefined;
  /** Stops the wait for the lock; it does not stop the run */
  signal?: AbortSignal | undefined;
  /** Called when the wait for the lock starts, and again when another run got the lock first */
  onWaiting?: ((holder: DeployLockHolder | undefined) => void) | undefined;
}

/** A deploy lock while its run goes on. */
export interface HeldDeployLock {
  readonly workspaceId: string;
  /** Aborts when the lock is lost or the run is stopped, from when on no write is sent. */
  readonly signal: AbortSignal;
  /** Milliseconds left of the time the run may wait for others */
  remainingWaitMs: () => number;
  /** Environment variables that pass the lock to a command the run starts */
  environment: () => { TAILOR_DEPLOY_LOCK: string };
  /**
   * After the lock was lost, take it back once, without waiting, for writes that must not be left
   * undone. The run that lost the lock fails either way.
   */
  takeBack: <T>(run: () => Promise<T>) => Promise<TakenBack<T>>;
}

/** What {@link HeldDeployLock.takeBack} did. */
type TakenBack<T> = { taken: true; value: T } | { taken: false; error: unknown };

type LockRequest = {
  client: OperatorClient;
  workspaceId: string;
  profile: string | undefined;
  requestId: string;
  operation: string;
};

type Grant = { token: string; ttlMs: number; deadline: LeaseDeadline };

type Owned = {
  lease: DeployLease;
  lock: HeldDeployLock;
  lost: () => boolean;
  runSettled: () => void;
  close: () => Promise<void>;
  stop: (reason: unknown) => Promise<void>;
};

const locks = new AsyncLocalStorage<HeldDeployLock>();
const stoppable = new Set<(reason: unknown) => Promise<void>>();

/**
 * The deploy lock of the enclosing {@link withDeployLock}.
 * @returns The lock, or undefined outside one
 */
export function currentDeployLock(): HeldDeployLock | undefined {
  return locks.getStore();
}

/**
 * The lock of the enclosing {@link withDeployLock} once it was lost or its run was stopped, after
 * which the run's changes are refused.
 * @returns The lock, or undefined while changes are accepted
 */
export function endedDeployLock(): HeldDeployLock | undefined {
  const lock = currentDeployLock();
  return lock?.signal.aborted ? lock : undefined;
}

/**
 * Stop every run of this process that holds or waits for a deploy lock: its writes are refused, its
 * lock's signal aborts, and once the writes in flight are answered its lock is released.
 * @param reason - What refused writes and the signal carry
 */
export async function stopDeployLocks(reason: unknown): Promise<void> {
  await Promise.all(
    [...stoppable].map(async (stop) => {
      await stop(reason);
      stoppable.delete(stop);
    }),
  );
}

function oneLine(text: string): string {
  // oxlint-disable-next-line no-control-regex -- the holder chose the text, and it goes to a terminal
  const controls = /[\u0000-\u001f\u007f-\u009f]+/g;
  return plainRedacted(text).replace(controls, " ").trim();
}

function isoSeconds(timestamp: Timestamp | undefined): string | undefined {
  return (
    timestamp &&
    timestampDate(timestamp)
      .toISOString()
      .replace(/\.\d+Z$/, "Z")
  );
}

/**
 * Describe a lock the Platform returned.
 * @param lock - The lock
 * @returns Its holder
 */
export function deployLockHolder(lock: DeployLock): DeployLockHolder {
  const description = oneLine(lock.description);
  const acquiredAt = isoSeconds(lock.acquiredAt);
  const expiresAt = isoSeconds(lock.expiresAt);
  return {
    lockId: lock.lockId,
    user: oneLine(lock.holderEmail || lock.holderUserId),
    operation: oneLine(lock.operation),
    ...(description && { description }),
    ...(acquiredAt && { acquiredAt }),
    ...(expiresAt && { expiresAt }),
  };
}

/**
 * Say who holds a workspace's deploy lock.
 * @param workspaceId - The workspace
 * @param holder - The holder, or undefined when the Platform did not name it
 * @returns One sentence
 */
export function deployLockHeldMessage(
  workspaceId: string,
  holder: DeployLockHolder | undefined,
): string {
  if (!holder) return `Workspace ${workspaceId} is locked by another run.`;
  const facts = [
    `tailor ${holder.operation}`,
    holder.description,
    holder.acquiredAt && `since ${holder.acquiredAt}`,
    holder.expiresAt && `expires ${holder.expiresAt}`,
  ].filter(Boolean);
  return `Workspace ${workspaceId} is locked by ${holder.user} (${facts.join(", ")}).`;
}

function ciRunUrl(): string {
  const { GITHUB_ACTIONS, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  if (!GITHUB_ACTIONS || !GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID) return "";
  return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
}

async function holderIn(refusal: ConnectError): Promise<DeployLockHolder | undefined> {
  const { DeployLockSchema } =
    await import("@tailor-platform/tailor-proto/deploy_lock_resource_pb");
  const [lock] = refusal.findDetails(DeployLockSchema);
  return lock && deployLockHolder(lock);
}

async function requestLock(request: LockRequest, waiting: boolean): Promise<Grant> {
  const { client, workspaceId, requestId, operation } = request;
  const sent = deadlineAfter(0);
  const { token, ttl } = await client.acquireDeployLock(
    { workspaceId, requestId, operation, description: ciRunUrl(), waiting },
    { timeoutMs: CALL_TIMEOUT_MS },
  );
  if (!ttl) throw internalError("AcquireDeployLock returned no TTL");
  logger.registerSecret(token);
  markDeployLockTokenIssued(token);
  return { token, ttlMs: durationMs(ttl), deadline: extended(sent, durationMs(ttl)) };
}

function extended(from: LeaseDeadline, ms: number): LeaseDeadline {
  return { wallMs: from.wallMs + ms, monotonicMs: from.monotonicMs + ms };
}

const PASSING_CODES: ReadonlySet<Code> = new Set([
  Code.DeadlineExceeded,
  Code.Unavailable,
  Code.ResourceExhausted,
  Code.Internal,
]);

const UNANSWERED_SUGGESTION =
  "Check network connectivity and platform availability, then run the command again. The Platform may have granted the deploy lock without this command learning of it; such a lock ends by itself within about a minute.";

function mayPass(error: unknown): error is Error {
  return error instanceof ConnectError ? PASSING_CODES.has(error.code) : isRequestFailure(error);
}

function warnRequestFailed(workspaceId: string, error: Error, leftMs: number): void {
  reportWarning({
    type: "deployLockRequestFailed",
    message: `Could not ask for the deploy lock of workspace ${workspaceId}. Trying again for up to ${Math.ceil(leftMs / 1000)} seconds. Reason: ${error.message}`,
    context: { workspaceId, error: error.message },
  });
}

async function acquire(
  request: LockRequest,
  waitUntil: LeaseDeadline,
  signal: AbortSignal | undefined,
  onWaiting: WithDeployLockOptions["onWaiting"],
): Promise<Grant> {
  const { workspaceId } = request;
  let waitingFor: string | undefined;
  let warned = false;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await requestLock(request, waitingFor !== undefined);
    } catch (error) {
      signal?.throwIfAborted();
      const left = msUntil(waitUntil);
      if (mayPass(error)) {
        if (left <= 0) throw withErrorDiagnostics(error, { suggestion: UNANSWERED_SUGGESTION });
        if (warned) logger.debug(`Could not ask for the deploy lock: ${error.message}`);
        else warnRequestFailed(workspaceId, error, left);
        warned = true;
        await sleep(Math.min(left, ACQUIRE_INTERVAL_MS), signal);
        continue;
      }
      if (!(error instanceof ConnectError)) throw error;
      if (error.code === Code.NotFound) {
        throw CLIError({
          code: "WORKSPACE_NOT_FOUND",
          message: `Workspace "${workspaceId}" was not found, or it is being deleted.`,
          context: { workspaceId },
          cause: error,
        });
      }
      if (error.code !== Code.Aborted) throw error;
      warned = false;
      const holder = await holderIn(error);
      if (left <= 0) {
        throw CLIError({
          code: "DEPLOY_LOCK_HELD",
          message: deployLockHeldMessage(workspaceId, holder),
          suggestion:
            "Run the command again later, or make it wait for the lock: `--lock-wait-timeout` on the command line, `lockWaitTimeout` in the programmatic API.",
          next: {
            command: "tailor",
            args: [
              "workspace",
              "lock",
              "get",
              ...recoveryContextArgs({ workspaceId, profile: request.profile }),
            ],
          },
          context: { workspaceId, holder },
          cause: error,
        });
      }
      const lockId = holder?.lockId ?? "";
      if (lockId !== waitingFor) onWaiting?.(holder);
      waitingFor = lockId;
      await sleep(Math.min(left, ACQUIRE_INTERVAL_MS), signal);
    }
  }
}

function warnNotReleased(workspaceId: string, ttlMs: number, why: string): void {
  reportWarning({
    type: "deployLockNotReleased",
    message: `The deploy lock of workspace ${workspaceId} was not released: ${why}`,
    suggestion: `It ends by itself within ${Math.ceil(ttlMs / 1000)} seconds. Until then other runs find the workspace locked.`,
    context: { workspaceId },
  });
}

function own(request: LockRequest, grant: Grant, waitUntil: LeaseDeadline): Owned {
  const { client, workspaceId } = request;
  const { token } = grant;
  let { ttlMs, deadline } = grant;
  let timer: NodeJS.Timeout | undefined;
  let deadlineDir: string | undefined;
  let deadlineFile = "";
  let over = false;
  let lost = false;
  let stopped = false;
  let closing: Promise<void> | undefined;
  const controller = new AbortController();
  const settled = Promise.withResolvers<void>();
  const lease = createDeployLease({ workspaceId, token, remainingMs: () => msUntil(deadline) });

  const end = (): void => {
    over = true;
    clearTimeout(timer);
    if (deadlineDir === undefined) return;
    try {
      fs.rmSync(deadlineDir, { recursive: true, force: true });
    } catch (error) {
      logger.debug(`Could not remove ${deadlineDir}: ${errorSummary(error)}`);
    }
  };

  const lose = (cause: unknown): void => {
    lost = true;
    const error = deployLockLostError(workspaceId, { cause });
    lease.refuseWrites(error);
    end();
    controller.abort(error);
  };

  const scheduleRenewal = (ms: number): void => {
    timer = setTimeout(() => void renew(), ms);
    timer.unref();
  };

  const renew = async (): Promise<void> => {
    const sent = deadlineAfter(0);
    const left = msUntil(deadline);
    if (left <= 0) {
      lose(undefined);
      return;
    }
    try {
      const { ttl } = await client.renewDeployLock(
        { workspaceId, token },
        { timeoutMs: Math.min(CALL_TIMEOUT_MS, left) },
      );
      if (over) return;
      if (ttl) ttlMs = durationMs(ttl);
      deadline = extended(sent, ttlMs);
      if (deadlineDir !== undefined) writeLeaseDeadline(deadlineFile, deadline);
      scheduleRenewal(ttlMs / 3);
    } catch (error) {
      if (over) return;
      if (error instanceof ConnectError && error.code === Code.Aborted) {
        lose(error);
        return;
      }
      logger.debug(`Could not renew the deploy lock: ${errorSummary(error)}`);
      scheduleRenewal(Math.min(RENEW_RETRY_INTERVAL_MS, Math.max(msUntil(deadline), 0)));
    }
  };

  const release = async (): Promise<void> => {
    lease.refuseWrites(internalError("A change was requested after the deploy lock was released."));
    const answered = await within(ttlMs, lease.writesSettled());
    if (over) return;
    end();
    if (!answered) {
      warnNotReleased(workspaceId, ttlMs, "the Platform did not answer a change in time.");
      return;
    }
    try {
      await client.releaseDeployLock({ workspaceId, token }, { timeoutMs: CALL_TIMEOUT_MS });
    } catch (error) {
      warnNotReleased(workspaceId, ttlMs, toError(error).message);
    }
  };

  const close = (): Promise<void> => {
    closing ??= release();
    return closing;
  };

  scheduleRenewal(ttlMs / 3);

  return {
    lease,
    lost: () => lost,
    runSettled: settled.resolve,
    close,
    stop: async (reason) => {
      stopped = true;
      lease.refuseWrites(reason);
      controller.abort(reason);
      if (lease.wrote()) await within(STOPPED_RUN_GRACE_MS, settled.promise);
      await close();
    },
    lock: {
      workspaceId,
      signal: controller.signal,
      remainingWaitMs: () => Math.max(msUntil(waitUntil), 0),
      environment: () => {
        if (deadlineDir === undefined && !over) {
          deadlineDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailor-deploy-lock-"));
          deadlineFile = path.join(deadlineDir, "deadline.json");
          writeLeaseDeadline(deadlineFile, deadline);
        }
        return { TAILOR_DEPLOY_LOCK: `${workspaceId}:${token}:${deadlineFile}` };
      },
      takeBack: async (run) => {
        if (!lost || stopped) return { taken: false, error: controller.signal.reason };
        await within(ttlMs, lease.writesSettled());
        let again: Grant;
        try {
          again = await acquire(request, deadlineAfter(0), undefined, undefined);
        } catch (error) {
          return { taken: false, error };
        }
        return { taken: true, value: await hold(own(request, again, deadlineAfter(0)), run) };
      },
    },
  };
}

/**
 * Wait for a promise, but only so long.
 * @param ms - Milliseconds to wait
 * @param promise - What to wait for
 * @returns Whether it settled in time
 */
async function within(ms: number, promise: Promise<unknown>): Promise<boolean> {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      promise.then(() => true),
      sleep(ms, timeout.signal).then(
        () => false,
        () => false,
      ),
    ]);
  } finally {
    timeout.abort();
  }
}

async function hold<T>(owned: Owned, run: (lock: HeldDeployLock) => Promise<T>): Promise<T> {
  const { lease, lock, lost, runSettled, close, stop } = owned;
  stoppable.add(stop);
  try {
    let value: T;
    try {
      value = await locks.run(lock, () => runWithDeployLease(lease, () => run(lock)));
    } catch (error) {
      if (lost() || isDeployLockLost(error)) throw lostError(lock.workspaceId, error);
      throw error;
    }
    if (lost()) throw lostError(lock.workspaceId, undefined);
    return value;
  } finally {
    runSettled();
    await close();
    stoppable.delete(stop);
  }
}

function lostError(workspaceId: string, error: unknown): CLIError {
  if (error === undefined || isDeployLockLost(error)) {
    return deployLockLostError(workspaceId, { cause: error });
  }
  const { error: settled } = errorToJson(error);
  const { message, suggestion } = settled;
  return deployLockLostError(workspaceId, {
    cause: error,
    details: [message, suggestion].filter((part) => typeof part === "string").join(" "),
    context: { error: settled },
  });
}

async function holdInherited<T>(
  lease: DeployLease,
  run: (lock: HeldDeployLock) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const settled = Promise.withResolvers<void>();
  const lock: HeldDeployLock = {
    workspaceId: lease.workspaceId,
    signal: controller.signal,
    remainingWaitMs: () => 0,
    environment: () => ({ TAILOR_DEPLOY_LOCK: readStringEnv("TAILOR_DEPLOY_LOCK") ?? "" }),
    takeBack: async () => ({ taken: false, error: deployLockLostError(lease.workspaceId) }),
  };
  return await hold(
    {
      lease,
      lock,
      lost: () => false,
      runSettled: settled.resolve,
      close: async () => {},
      stop: async (reason) => {
        lease.refuseWrites(reason);
        controller.abort(reason);
        if (!lease.wrote()) return;
        await within(STOPPED_RUN_GRACE_MS, settled.promise);
        await within(STOPPED_RUN_GRACE_MS, lease.writesSettled());
      },
    },
    run,
  );
}

const waitSchema = z.strictObject({
  lockWaitTimeout: z
    .custom<number>(
      (value) => typeof value === "number" && value >= 0,
      "`lockWaitTimeout` must be a number of milliseconds, 0 or more",
    )
    .optional(),
});

/**
 * Run a command that changes a workspace while holding the workspace's deploy lock, which other
 * runs that take it cannot get until the run settles. The lock is renewed while the run goes on.
 * Every change the run requests from the Platform carries it, and is refused once it is lost; the
 * run then fails with `DEPLOY_LOCK_LOST`, however it settles.
 *
 * A run inside another one for the same workspace shares its lock, in the same process and in the
 * commands a deploy hook starts.
 * @param options - Workspace, what the run does, and how long to wait for the lock
 * @param run - The run
 * @returns What the run returns; rejects with `DEPLOY_LOCK_HELD`, without running, while another run holds the lock
 */
export async function withDeployLock<T>(
  options: WithDeployLockOptions,
  run: (lock: HeldDeployLock) => Promise<T>,
): Promise<T> {
  const { deps = defaultCliDeps, profile, workspaceId, operation, signal, onWaiting } = options;
  const { lockWaitTimeout } = parseOptions(waitSchema, {
    lockWaitTimeout: options.lockWaitTimeoutMs,
  });
  const current = currentDeployLock();
  if (current?.workspaceId === workspaceId) return await run(current);
  const inherited = inheritedDeployLease();
  if (inherited?.workspaceId === workspaceId) return await holdInherited(inherited, run);

  const waitUntil = deadlineAfter(lockWaitTimeout ?? 0);
  const stopping = new AbortController();
  const finished = Promise.withResolvers<void>();
  const stopAcquiring = async (reason: unknown): Promise<void> => {
    stopping.abort(reason);
    await finished.promise;
  };
  const waitSignal = signal ? AbortSignal.any([signal, stopping.signal]) : stopping.signal;
  let owned: Owned;
  stoppable.add(stopAcquiring);
  try {
    const accessToken = await loadAccessToken({ profile, signal: waitSignal });
    const client = await deps.initOperatorClient(accessToken, undefined, {
      pingTimeoutMs: CALL_TIMEOUT_MS,
    });
    const request = { client, workspaceId, profile, requestId: randomUUID(), operation };
    owned = own(request, await acquire(request, waitUntil, waitSignal, onWaiting), waitUntil);
    if (waitSignal.aborted) {
      await owned.close();
      waitSignal.throwIfAborted();
    }
  } finally {
    stoppable.delete(stopAcquiring);
    finished.resolve();
  }
  return await hold(owned, run);
}
