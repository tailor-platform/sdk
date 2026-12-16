import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as path from "pathe";
import { z } from "zod";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { CLIError, internalError } from "#/cli/errors/errors";
import { TurnQueue } from "#/cli/platform/turn-queue";
import { sleep } from "#/cli/platform/wait-error";
import type { PlanContext } from "#/cli/deploy/types";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

// strip unknown keys
const SecretsStateEntrySchema = z.object({
  hash: z.string(),
  updateTime: z.string().optional(),
});

// strip unknown keys
const SecretsStateSchema = z.object({
  vaults: z.record(z.string(), z.record(z.string(), SecretsStateEntrySchema)),
  connections: z.record(z.string(), z.string()).optional(),
});

// strip unknown keys
const PersistedSecretsStateSchema = z.object({
  version: z.literal(2),
  workspaceId: z.string(),
  applicationKey: z.string(),
  state: SecretsStateSchema,
});

export type SecretsState = z.infer<typeof SecretsStateSchema>;
type PersistedSecretsState = z.infer<typeof PersistedSecretsStateSchema>;

export type SecretsStateScope = {
  readonly workspaceId: string;
  /** Config being deployed; a relative output directory resolves against its directory. */
  readonly configPath: string;
} & (
  | { readonly applicationId: string | undefined; readonly applicationName: string }
  | { readonly workspace: true }
);

/**
 * Build the secrets state scope of the config a plan deploys: its application, or the workspace
 * config itself.
 * @param context - Planning context
 * @returns Secrets state scope for the plan's workspace, owner, and config
 */
export function secretsStateScope(
  context: Pick<PlanContext, "owner" | "workspaceId" | "config">,
): SecretsStateScope {
  const { owner, workspaceId } = context;
  const configPath = context.config.path;
  if (owner.kind === "workspace") return { workspaceId, configPath, workspace: true };
  return { workspaceId, configPath, applicationId: owner.id, applicationName: owner.name };
}

function stateKeyOf(scope: SecretsStateScope): string | undefined {
  if ("workspace" in scope) return "workspace";
  return scope.applicationId ? `id:${scope.applicationId}` : undefined;
}

/**
 * Get the file path for one workspace and application's secrets state JSON.
 * @param scope - Workspace and application identity for the deployment
 * @returns Absolute path to the scoped state file
 */
export function getSecretsStatePath(scope: SecretsStateScope): string {
  const scopeHash = hashValue(JSON.stringify([scope.workspaceId, applicationStateKey(scope)]));
  return path.resolve(
    path.dirname(scope.configPath),
    getDistDir(),
    "secrets-state",
    `${scopeHash}.json`,
  );
}

function loadPersistedSecretsState(scope: SecretsStateScope): PersistedSecretsState | undefined {
  try {
    const raw = readFileSync(getSecretsStatePath(scope), "utf-8");
    const parsed = PersistedSecretsStateSchema.safeParse(JSON.parse(raw));
    if (
      !parsed.success ||
      parsed.data.workspaceId !== scope.workspaceId ||
      parsed.data.applicationKey !== applicationStateKey(scope)
    ) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

function applicationStateKey(scope: SecretsStateScope): string {
  const key = stateKeyOf(scope);
  if (key === undefined) {
    throw internalError("An application config without a stable id keeps no secrets state");
  }
  return key;
}

/**
 * Load secrets hash state for one workspace and application from disk.
 * @param scope - Workspace and application identity for the deployment
 * @returns Persisted state, or empty state if the scope is missing or the file is invalid
 */
export function loadSecretsState(scope: SecretsStateScope): SecretsState {
  if (stateKeyOf(scope) === undefined) {
    return { vaults: {} };
  }
  return loadPersistedSecretsState(scope)?.state ?? { vaults: {} };
}

/**
 * Save secrets hash state for one workspace and application to disk.
 * @param scope - Workspace and application identity for the deployment
 * @param state - The secrets state to persist
 */
export function saveSecretsState(scope: SecretsStateScope, state: SecretsState): void {
  if (stateKeyOf(scope) === undefined) {
    return;
  }
  const filePath = getSecretsStatePath(scope);
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  // Write via a temp file and rename so concurrent readers never see torn JSON.
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  writeFileSync(
    tempPath,
    JSON.stringify(
      {
        version: 2,
        workspaceId: scope.workspaceId,
        applicationKey: applicationStateKey(scope),
        state,
      } satisfies PersistedSecretsState,
      null,
      2,
    ),
    "utf-8",
  );
  renameSync(tempPath, filePath);
}

/**
 * Compute SHA-256 hex digest of a value.
 * @param value - The string to hash
 * @returns Hex-encoded SHA-256 hash
 */
export function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Serialize a platform timestamp into the string stored as update evidence.
 * @param updateTime - Timestamp from a Secret Manager list or mutation response
 * @returns Serialized timestamp, or undefined when the platform sent none
 */
export function serializeUpdateTime(updateTime: Timestamp | undefined): string | undefined {
  return updateTime === undefined ? undefined : `${updateTime.seconds}.${updateTime.nanos}`;
}

const LOCK_POLL_INTERVAL_MS = 100;
const LOCK_ACQUIRE_TIMEOUT_MS = 5 * 60 * 1000;
// A holder refreshes the lock directory mtime while working, so a lock whose
// mtime is older than the lease can only belong to a crashed or stopped
// process and is safe to steal.
const LOCK_HEARTBEAT_INTERVAL_MS = 10 * 1000;
const LOCK_LEASE_MS = 60 * 1000;

const localTurns = new TurnQueue();

/**
 * Run a remote-update/state-save sequence exclusively for one target's secrets state.
 *
 * Serializes concurrent deploys to the same workspace and application (across
 * processes sharing the same output directory) so the persisted hash state
 * always reflects the last remote write.
 * @param scope - Workspace and application identity for the deployment
 * @param fn - Critical section performing remote updates and the state save
 * @param signal - Stops the wait for the lock; the call then rejects with the signal's reason
 * @returns The value returned by fn
 */
export async function withSecretsStateLock<T>(
  scope: SecretsStateScope,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (stateKeyOf(scope) === undefined) {
    return fn();
  }
  const lockPath = `${getSecretsStatePath(scope)}.lock`;
  return await localTurns.run(lockPath, signal, async () => {
    const token = await acquireFileLock(lockPath, signal);
    const heartbeat = setInterval(() => refreshLock(lockPath, token), LOCK_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
      releaseFileLock(lockPath, token);
    }
  });
}

async function acquireFileLock(lockPath: string, signal: AbortSignal | undefined): Promise<string> {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    let created = true;
    try {
      mkdirSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      created = false;
    }
    if (created) {
      try {
        writeFileSync(
          path.join(lockPath, "owner.json"),
          JSON.stringify({ pid: process.pid, token }),
        );
      } catch (error) {
        rmSync(lockPath, { recursive: true, force: true });
        throw error;
      }
      return token;
    }
    if (isLockExpired(lockPath) && stealLock(lockPath)) {
      continue;
    }
    if (Date.now() >= deadline) {
      const resolvedLockPath = path.resolve(lockPath);
      throw CLIError({
        code: "DEPLOY_LOCK_TIMEOUT",
        message:
          "Timed out waiting for another deploy to the same workspace and application to finish.",
        suggestion:
          "Wait for it to complete and retry; an interrupted deploy recovers automatically within a minute. " +
          `If the error persists, stop any \`tailor deploy\` still running from this project directory, then delete the lock directory ${resolvedLockPath} and retry.`,
        context: { lockPath: resolvedLockPath },
      });
    }
    await sleep(LOCK_POLL_INTERVAL_MS, signal);
  }
}

function isLockExpired(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_LEASE_MS;
  } catch {
    return false;
  }
}

function readLockToken(lockPath: string): unknown {
  try {
    return (
      JSON.parse(readFileSync(path.join(lockPath, "owner.json"), "utf-8")) as { token?: unknown }
    ).token;
  } catch {
    return undefined;
  }
}

function refreshLock(lockPath: string, token: string): void {
  if (readLockToken(lockPath) !== token) {
    return;
  }
  const now = new Date();
  try {
    utimesSync(lockPath, now, now);
  } catch {
    // The lock disappeared or was stolen; the release path handles ownership.
  }
}

function releaseFileLock(lockPath: string, token: string): void {
  // Only remove a lock this process still owns, so a holder whose lease
  // expired cannot delete the current holder's lock.
  if (readLockToken(lockPath) !== token) {
    return;
  }
  rmSync(lockPath, { recursive: true, force: true });
}

function stealLock(lockPath: string): boolean {
  // Rename first so concurrent stealers cannot remove a lock that another
  // contender has just re-acquired.
  const trash = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lockPath, trash);
  } catch {
    return false;
  }
  if (isLockExpired(trash)) {
    rmSync(trash, { recursive: true, force: true });
    return true;
  }
  // A live holder re-acquired or refreshed the lock between the expiry check
  // and the rename; hand it back.
  try {
    renameSync(trash, lockPath);
  } catch {
    rmSync(trash, { recursive: true, force: true });
  }
  return false;
}
