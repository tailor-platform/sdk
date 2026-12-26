import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "pathe";
import { z } from "zod";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { internalError } from "#/cli/errors/errors";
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
