import * as crypto from "node:crypto";
import { resolverBundleKey } from "#/cli/bundler/resolver-bundle-key";
import { internalError } from "#/cli/errors/errors";
import { createApplyLimiter } from "#/cli/platform/apply-concurrency";
import { isNotFoundError, type OperatorClient } from "#/cli/platform/client";
import { createChangeSet, type ChangeSet, type HasName } from "./change-set";
import { applicationsListing } from "./deploy-application";
import {
  buildMetaRequest,
  type DeployOwner,
  labelRefreshOf,
  ownsOrTakesOver,
  type MetadataLabelWrite,
  resourceTrn,
  type WithLabel,
  writeMetadataLabels,
} from "./label";
import { createOwnershipTracker, fetchExistingResourcesWithLabels } from "./owned-resource";
import type { ConfigServices } from "#/cli/services/application";
import type { BundledScripts, FunctionEntry } from "#/cli/services/function-registry-types";
import type { CollectedJob } from "#/cli/services/workflow/service";
import type { ListingApplication } from "./deploy-application";
import type { ApplyPhase } from "./phase";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import type {
  CreateFunctionRegistryRequestSchema,
  UpdateFunctionRegistryRequestSchema,
} from "@tailor-platform/tailor-proto/function_registry_pb";

export type { BundledScripts, FunctionEntry } from "#/cli/services/function-registry-types";

const CHUNK_SIZE = 64 * 1024; // 64KB

type FunctionUpload = {
  name: string;
  workspaceId: string;
  entry: FunctionEntry;
  metaRequest: MetadataLabelWrite;
};

type DeleteFunction = {
  name: string;
  workspaceId: string;
};

type FunctionRegistryChangeSet = ChangeSet<FunctionUpload, FunctionUpload, DeleteFunction>;

/**
 * Compute SHA-256 content hash for a script string.
 * @param content - Script content to hash
 * @returns Hex-encoded SHA-256 hash
 */
function computeContentHash(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

export const RESOLVER_PREFIX = "resolver--";
export const EXECUTOR_PREFIX = "executor--";
export const WORKFLOW_PREFIX = "workflow--";
export const AUTH_HOOK_PREFIX = "auth-hook--";

/**
 * Build a function registry name for a resolver.
 * @param namespace - Resolver namespace
 * @param resolverName - Resolver name
 * @returns Function registry name
 */
export function resolverFunctionName(namespace: string, resolverName: string): string {
  return `${RESOLVER_PREFIX}${namespace}--${resolverName}`;
}

/**
 * Build a function registry name for an executor.
 * @param executorName - Executor name
 * @returns Function registry name
 */
export function executorFunctionName(executorName: string): string {
  return `${EXECUTOR_PREFIX}${executorName}`;
}

/**
 * Build a function registry name for a workflow job.
 * @param jobName - Workflow job name
 * @returns Function registry name
 */
export function workflowJobFunctionName(jobName: string): string {
  return `${WORKFLOW_PREFIX}${jobName}`;
}

/**
 * Collect the workflow jobs a function registry plan leaves unchanged.
 * @param changeSet - Function registry change set
 * @returns Workflow job names left unchanged
 */
export function collectUnchangedWorkflowJobs(
  changeSet: Pick<ChangeSet<HasName, HasName, HasName>, "unchanged">,
): Set<string> {
  return new Set(
    changeSet.unchanged
      .filter((item) => item.name.startsWith(WORKFLOW_PREFIX))
      .map((item) => item.name.slice(WORKFLOW_PREFIX.length)),
  );
}

/**
 * Collect when the function registry last stored the script of each workflow job it leaves unchanged.
 * @param plan - Function registry plan
 * @param plan.changeSet - Function registry change set
 * @param plan.existingMap - Entries the registry listed
 * @returns Update time by workflow job name
 */
export function collectUnchangedWorkflowJobUpdatedAt(plan: {
  changeSet: Pick<ChangeSet<HasName, HasName, HasName>, "unchanged">;
  existingMap: Readonly<
    Record<string, { resource: { updatedAt?: Timestamp | undefined } } | undefined>
  >;
}): Map<string, Timestamp> {
  const updatedAt = new Map<string, Timestamp>();
  for (const { name } of plan.changeSet.unchanged) {
    const stored = plan.existingMap[name]?.resource.updatedAt;
    if (name.startsWith(WORKFLOW_PREFIX) && stored) {
      updatedAt.set(name.slice(WORKFLOW_PREFIX.length), stored);
    }
  }
  return updatedAt;
}

/**
 * Split function registry changes into grouped buckets by resource-name prefix.
 * @param changeSet - Function registry change set
 * @returns Grouped function registry changes by resource kind
 */
export function splitFunctionRegistryChanges<
  C extends HasName,
  U extends HasName,
  D extends HasName,
  R extends HasName,
>(changeSet: ChangeSet<C, U, D, R>) {
  type Buckets<T> = {
    workflowJob: T[];
    resolver: T[];
    executor: T[];
    authHook: T[];
    other: T[];
  };

  function partition<T extends HasName>(items: ReadonlyArray<T>): Buckets<T> {
    const buckets: Buckets<T> = {
      workflowJob: [],
      resolver: [],
      executor: [],
      authHook: [],
      other: [],
    };
    for (const item of items) {
      if (item.name.startsWith(WORKFLOW_PREFIX)) buckets.workflowJob.push(item);
      else if (item.name.startsWith(RESOLVER_PREFIX)) buckets.resolver.push(item);
      else if (item.name.startsWith(EXECUTOR_PREFIX)) buckets.executor.push(item);
      else if (item.name.startsWith(AUTH_HOOK_PREFIX)) buckets.authHook.push(item);
      else buckets.other.push(item);
    }
    return buckets;
  }

  const creates = partition(changeSet.creates);
  const updates = partition(changeSet.updates);
  const deletes = partition(changeSet.deletes);
  const replaces = partition(changeSet.replaces);
  const unchanged = partition(changeSet.unchanged);

  function collect<K extends keyof Buckets<unknown>>(key: K) {
    return {
      creates: creates[key],
      updates: updates[key],
      deletes: deletes[key],
      replaces: replaces[key],
      unchanged: unchanged[key],
    };
  }

  return {
    workflowJobChanges: collect("workflowJob"),
    resolverFunctionChanges: collect("resolver"),
    executorFunctionChanges: collect("executor"),
    authHookFunctionChanges: collect("authHook"),
    otherChanges: collect("other"),
  };
}

/**
 * Build a function registry name for an auth hook.
 * @param authName - Auth namespace name
 * @param hookPoint - Hook point identifier (e.g. "before-login")
 * @returns Function registry name
 */
export function authHookFunctionName(authName: string, hookPoint: string): string {
  return `auth-hook--${authName}--${hookPoint}`;
}

/**
 * Collect all function entries from in-memory bundled scripts for all services.
 * @param application - Services the config defines
 * @param workflowJobs - Collected workflow jobs from config
 * @param bundledScripts - In-memory bundled code organized by kind
 * @returns Array of function entries to register
 */
export function collectFunctionEntries(
  application: Readonly<ConfigServices>,
  workflowJobs: CollectedJob[],
  bundledScripts: BundledScripts,
): FunctionEntry[] {
  const entries: FunctionEntry[] = [];

  // Resolvers
  for (const pipeline of application.resolverServices) {
    for (const resolver of Object.values(pipeline.resolvers)) {
      const content = bundledScripts.resolvers.get(
        resolverBundleKey(pipeline.namespace, resolver.name),
      );
      if (!content) {
        throw internalError(
          `Bundled code not found for resolver: ${pipeline.namespace}/${resolver.name}`,
        );
      }
      entries.push({
        name: resolverFunctionName(pipeline.namespace, resolver.name),
        scriptContent: content,
        contentHash: computeContentHash(content),
        description: `Resolver: ${pipeline.namespace}/${resolver.name}`,
        pipelineNamespace: pipeline.namespace,
      });
    }
  }

  // Executors
  if (application.executorService) {
    const executors = application.executorService.executors;
    for (const executor of Object.values(executors)) {
      if (executor.operation.kind === "function" || executor.operation.kind === "jobFunction") {
        const content = bundledScripts.executors.get(executor.name);
        if (!content) {
          throw internalError(`Bundled code not found for executor: ${executor.name}`);
        }
        entries.push({
          name: executorFunctionName(executor.name),
          scriptContent: content,
          contentHash: computeContentHash(content),
          description: `Executor: ${executor.name}`,
        });
      }
    }
  }

  // Workflow jobs
  for (const job of workflowJobs) {
    const content = bundledScripts.workflowJobs.get(job.name);
    if (!content) {
      throw internalError(`Bundled code not found for workflow job: ${job.name}`);
    }
    entries.push({
      name: workflowJobFunctionName(job.name),
      scriptContent: content,
      contentHash: computeContentHash(content),
      description: `Workflow job: ${job.name}`,
    });
  }

  // Auth hooks
  for (const authService of application.authServices) {
    if (authService.config.hooks?.beforeLogin) {
      const authName = authService.config.name;
      const funcName = authHookFunctionName(authName, "before-login");
      const content = bundledScripts.authHooks.get(funcName);
      if (!content) {
        throw internalError(`Bundled code not found for auth hook: ${funcName}`);
      }
      entries.push({
        name: funcName,
        scriptContent: content,
        contentHash: computeContentHash(content),
        description: `Auth hook: ${authName}/before-login`,
      });
    }
  }

  return entries;
}

/**
 * Filter collected workflow jobs down to the ones actually bundled.
 * @param jobs - All collected workflow jobs
 * @param usedJobNames - Job names that were bundled
 * @returns Bundled workflow jobs only
 */
export function filterBundledWorkflowJobs(
  jobs: CollectedJob[],
  usedJobNames: readonly string[],
): CollectedJob[] {
  const used = new Set(usedJobNames);
  return jobs.filter((job) => used.has(job.name));
}

type ExistingFunction = {
  name: string;
  contentHash: string;
  updatedAt?: Timestamp | undefined;
};

/**
 * Plan function registry changes based on current and desired state.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param owner - Owner of the resources the deploy manages
 * @param entries - Desired function entries
 * @param previousExisting - A prior call's fetched existing registry entries, reused instead of
 *   re-listing them from the platform (the remote function registry cannot have changed between
 *   a deploy's first plan and its conditional rebuild's replan; only `entries`, the desired side, does)
 * @param applications - Applications of the config, whose listings label resolver functions for a workspace owner
 * @returns Planned changes
 */
export async function planFunctionRegistry(
  client: OperatorClient,
  workspaceId: string,
  owner: DeployOwner,
  entries: FunctionEntry[],
  previousExisting?: WithLabel<ExistingFunction>,
  applications?: ReadonlyArray<ListingApplication>,
) {
  const changeSet: FunctionRegistryChangeSet = createChangeSet<
    FunctionUpload,
    FunctionUpload,
    DeleteFunction
  >("Function registry");
  const ownership = createOwnershipTracker(owner);

  const fetchedMap =
    previousExisting ??
    (await fetchExistingResourcesWithLabels({
      client,
      fetchPage: async (pageToken, maxPageSize) => {
        const response = await client.listFunctionRegistries({
          workspaceId,
          pageToken,
          pageSize: maxPageSize,
        });
        return [
          response.functions.map((f): ExistingFunction => ({
            name: f.name,
            contentHash: f.contentHash,
            updatedAt: f.updatedAt,
          })),
          response.nextPageToken,
        ];
      },
      getName: (func) => func.name,
      getTrn: (name) => resourceTrn(workspaceId, "function_registry", name),
    }));
  // Diffing below deletes matched entries to find what's left to remove, so
  // work on a copy and keep `fetchedMap` itself pristine for reuse.
  const existingMap = { ...fetchedMap };

  // Process desired entries
  for (const entry of entries) {
    const existing = existingMap[entry.name];
    const metaRequest = await buildMetaRequest({
      trn: resourceTrn(workspaceId, "function_registry", entry.name),
      owner,
      ...(entry.pipelineNamespace !== undefined &&
        applications && {
          onApps: applicationsListing(applications, "pipeline", entry.pipelineNamespace),
        }),
    });

    if (existing) {
      const owned = ownership.ownsDesired(existing.allLabels, {
        resourceType: "function_registry",
        resourceName: entry.name,
      });

      if (
        existing.resource.contentHash === entry.contentHash &&
        ownsOrTakesOver(existing.allLabels, owner)
      ) {
        changeSet.unchanged.push({
          name: entry.name,
          ...(owned
            ? labelRefreshOf(existing.allLabels, metaRequest)
            : { labelRefresh: metaRequest }),
        });
      } else {
        changeSet.updates.push({
          name: entry.name,
          workspaceId,
          entry,
          metaRequest,
        });
      }
      delete existingMap[entry.name];
    } else {
      changeSet.creates.push({
        name: entry.name,
        workspaceId,
        entry,
        metaRequest,
      });
    }
  }

  // Remaining entries in existingMap are candidates for deletion
  for (const [name, existing] of Object.entries(existingMap)) {
    if (!existing) continue;
    if (
      ownership.ownsRemaining(existing.allLabels, {
        resourceType: "function_registry",
        resourceName: name,
      })
    ) {
      changeSet.deletes.push({
        name,
        workspaceId,
      });
    }
  }

  const {
    workflowJobChanges,
    resolverFunctionChanges,
    executorFunctionChanges,
    authHookFunctionChanges,
  } = splitFunctionRegistryChanges(changeSet);
  return {
    changeSet,
    workflowJobChanges,
    resolverFunctionChanges,
    executorFunctionChanges,
    authHookFunctionChanges,
    ...ownership.result,
    // The takeover of the resolver namespace, executor, workflow, or Auth
    // service a function belongs to covers it.
    takeovers: [],
    existingMap: fetchedMap,
  };
}

/**
 * Build the message that opens a function's upload stream, ahead of its content chunks.
 * @param upload - Planned function create or update
 * @returns The stream's info message
 */
export function functionUploadInfoMessage(upload: FunctionUpload) {
  const { workspaceId, entry } = upload;
  return {
    payload: {
      case: "info" as const,
      value: {
        workspaceId,
        name: entry.name,
        description: entry.description,
        sizeBytes: BigInt(Buffer.byteLength(entry.scriptContent, "utf-8")),
        contentHash: entry.contentHash,
      },
    },
  };
}

/**
 * Upload a function script to the function registry using client streaming.
 * @param client - Operator client instance
 * @param upload - Planned function create or update
 * @param isCreate - Whether this is a create (true) or update (false)
 */
async function uploadFunctionScript(
  client: OperatorClient,
  upload: FunctionUpload,
  isCreate: boolean,
) {
  const buffer = Buffer.from(upload.entry.scriptContent, "utf-8");
  const info = functionUploadInfoMessage(upload);

  if (isCreate) {
    /** @yields {MessageInitShape<typeof CreateFunctionRegistryRequestSchema>} Create request messages (info header followed by content chunks) */
    async function* createStream(): AsyncIterable<
      MessageInitShape<typeof CreateFunctionRegistryRequestSchema>
    > {
      yield info;
      for (let i = 0; i < buffer.length; i += CHUNK_SIZE) {
        yield {
          payload: {
            case: "chunk" as const,
            value: buffer.subarray(i, Math.min(i + CHUNK_SIZE, buffer.length)),
          },
        };
      }
    }
    await client.createFunctionRegistry(createStream());
  } else {
    /** @yields {MessageInitShape<typeof UpdateFunctionRegistryRequestSchema>} Update request messages (info header followed by content chunks) */
    async function* updateStream(): AsyncIterable<
      MessageInitShape<typeof UpdateFunctionRegistryRequestSchema>
    > {
      yield info;
      for (let i = 0; i < buffer.length; i += CHUNK_SIZE) {
        yield {
          payload: {
            case: "chunk" as const,
            value: buffer.subarray(i, Math.min(i + CHUNK_SIZE, buffer.length)),
          },
        };
      }
    }
    await client.updateFunctionRegistry(updateStream());
  }
}

/**
 * Apply function registry changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned function registry changes
 * @param phase - Apply phase
 */
export async function applyFunctionRegistry(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planFunctionRegistry>>,
  phase: Extract<ApplyPhase, "create-update" | "delete"> = "create-update",
) {
  const { changeSet } = result;
  if (phase === "create-update") {
    // Streaming uploads bypass the client's unary concurrency cap, so bound
    // each upload + metadata pair here with the same apply-concurrency budget.
    const limitFunction = createApplyLimiter();

    await Promise.all([
      ...changeSet.creates.map((create) =>
        limitFunction(async () => {
          await uploadFunctionScript(client, create, true);
          await writeMetadataLabels(client, create.metaRequest);
        }),
      ),
      ...changeSet.updates.map((update) =>
        limitFunction(async () => {
          await uploadFunctionScript(client, update, false);
          await writeMetadataLabels(client, update.metaRequest);
        }),
      ),
      ...changeSet.unchanged.flatMap(({ labelRefresh }) =>
        labelRefresh ? [limitFunction(() => writeMetadataLabels(client, labelRefresh))] : [],
      ),
    ]);
  } else {
    await Promise.all(
      changeSet.deletes.map(async (del) => {
        try {
          await client.deleteFunctionRegistry({
            workspaceId: del.workspaceId,
            name: del.name,
          });
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
      }),
    );
  }
}
