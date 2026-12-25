import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import { z } from "zod";
import { readStringEnv } from "#/cli/args/env-vars";
import { CLIError, type CLIErrorOptions, isCLIError } from "#/cli/errors/errors";
import { logger } from "#/cli/ui/logger";

/** A held deploy lock, as the Operator client checks it before each write. */
export interface DeployLease {
  readonly workspaceId: string;
  readonly token: string;
  /** Throw when the lease ran out or {@link DeployLease.refuseWrites} was called. */
  assertWritable: () => void;
  /** Refuse every write from now on; the first reason given stays. */
  refuseWrites: (reason: unknown) => void;
  /** Count a write in flight until the function this returns is called. */
  startWrite: () => () => void;
  /** Whether a write was sent. */
  wrote: () => boolean;
  /** Wait until no write is in flight. */
  writesSettled: () => Promise<void>;
}

/** When a lease ends, on the wall clock and on the clock that all processes of a machine share. */
export type LeaseDeadline = { wallMs: number; monotonicMs: number };

const leaseDeadlineSchema = z.strictObject({ wallMs: z.number(), monotonicMs: z.number() });

/**
 * The deadline a number of milliseconds from now.
 * @param ms - Milliseconds until the deadline
 * @returns The deadline
 */
export function deadlineAfter(ms: number): LeaseDeadline {
  return {
    wallMs: Date.now() + ms,
    monotonicMs: Number(process.hrtime.bigint() / 1_000_000n) + ms,
  };
}

/**
 * Time left until a deadline by the clock on which more time passed: the monotonic clock stops
 * while some machines sleep, and the wall clock can be set back.
 * @param deadline - The deadline
 * @returns Milliseconds, zero or less once it passed
 */
export function msUntil(deadline: LeaseDeadline): number {
  const now = deadlineAfter(0);
  return Math.min(deadline.wallMs - now.wallMs, deadline.monotonicMs - now.monotonicMs);
}

/**
 * Write a deadline for the processes that inherit the lock, replacing the file in one step.
 * @param file - Path of the deadline file
 * @param deadline - The deadline
 */
export function writeLeaseDeadline(file: string, deadline: LeaseDeadline): void {
  const next = `${file}.next`;
  fs.writeFileSync(next, JSON.stringify(deadline));
  fs.renameSync(next, file);
}

function readRemainingMs(file: string): number {
  let content: unknown;
  try {
    content = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return 0;
  }
  const { data } = leaseDeadlineSchema.safeParse(content);
  return data ? msUntil(data) : 0;
}

/** What a run that lost its deploy lock adds to the error. */
export type DeployLockLoss = Pick<CLIErrorOptions, "cause" | "context" | "details">;

/**
 * The error of a run that lost its deploy lock.
 * @param workspaceId - Workspace the lock was for
 * @param loss - What told of the loss, or what the run failed with after it
 * @returns The error
 */
export function deployLockLostError(workspaceId: string, loss: DeployLockLoss = {}): CLIError {
  return CLIError({
    code: "DEPLOY_LOCK_LOST",
    message: `Lost the deploy lock of workspace ${workspaceId}.`,
    suggestion:
      "Another run may be changing the workspace now. Check that with `tailor workspace lock get`, then run the command again.",
    ...loss,
    context: { workspaceId, ...loss.context },
  });
}

/**
 * Whether an error is the refusal of a write whose run lost its deploy lock.
 * @param error - Error to check
 * @returns True for the error itself and for a `ConnectError` that wraps it
 */
export function isDeployLockLost(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isCLIError(error)) return error.code === "DEPLOY_LOCK_LOST";
  return isCLIError(error.cause) && error.cause.code === "DEPLOY_LOCK_LOST";
}

type DeployLeaseOptions = {
  workspaceId: string;
  token: string;
  remainingMs: () => number;
};

/**
 * Create the lease of a held deploy lock.
 * @param options - Workspace, token, and the time left until the lease ends
 * @returns The lease
 */
export function createDeployLease(options: DeployLeaseOptions): DeployLease {
  const { workspaceId, token, remainingMs } = options;
  let refusal: { reason: unknown } | undefined;
  let wrote = false;
  let inFlight = 0;
  let settled = Promise.withResolvers<void>();
  return {
    workspaceId,
    token,
    assertWritable: () => {
      if (refusal) throw refusal.reason;
      if (remainingMs() <= 0) throw deployLockLostError(workspaceId);
    },
    refuseWrites: (reason) => {
      refusal ??= { reason };
    },
    startWrite: () => {
      wrote = true;
      if (inFlight === 0) settled = Promise.withResolvers<void>();
      inFlight += 1;
      return () => {
        inFlight -= 1;
        if (inFlight === 0) settled.resolve();
      };
    },
    wrote: () => wrote,
    writesSettled: async () => {
      while (inFlight > 0) await settled.promise;
    },
  };
}

const leases = new AsyncLocalStorage<DeployLease>();
const issuedTokens = new Set<string>();

/**
 * Run with a lease that every write of the run to the lease's workspace is checked against.
 * @param lease - The lease
 * @param run - The run
 * @returns What the run returns
 */
export function runWithDeployLease<T>(lease: DeployLease, run: () => Promise<T>): Promise<T> {
  return leases.run(lease, run);
}

/**
 * The lease of the enclosing {@link runWithDeployLease}.
 * @returns The lease, or undefined outside one
 */
export function currentDeployLease(): DeployLease | undefined {
  return leases.getStore();
}

/**
 * Remember a token this process acquired, so that `TAILOR_DEPLOY_LOCK`, set for the commands hooks
 * run, gives the lock to no other run in this process.
 * @param token - The token
 */
export function markDeployLockTokenIssued(token: string): void {
  issuedTokens.add(token);
}

let inherited: { value: string; lease: DeployLease | undefined } | undefined;

/**
 * The lease that `TAILOR_DEPLOY_LOCK` passes on from the process that acquired the lock.
 * @returns The lease, or undefined when the variable is unset or names a token of this process
 */
export function inheritedDeployLease(): DeployLease | undefined {
  const value = readStringEnv("TAILOR_DEPLOY_LOCK");
  if (value === undefined) return undefined;
  if (inherited?.value !== value) {
    const [, workspaceId, token, file] = /^([^:]+):([^:]+):(.+)$/s.exec(value) ?? [];
    if (token) logger.registerSecret(token);
    inherited = {
      value,
      lease:
        workspaceId && token && file
          ? createDeployLease({ workspaceId, token, remainingMs: () => readRemainingMs(file) })
          : undefined,
    };
  }
  return inherited.lease && !issuedTokens.has(inherited.lease.token) ? inherited.lease : undefined;
}
