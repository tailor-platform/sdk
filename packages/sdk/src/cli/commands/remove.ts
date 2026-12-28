import { z } from "zod";
import {
  confirmationArgs,
  deployLockWaitTimeout,
  deploymentArgs,
  formatConfigArg,
  recoveryContextArgs,
  workspaceDeployLockArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import {
  configKindUnsupportedError,
  loadConfigFile,
  type LoadedConfig,
} from "#/cli/config/config-loader";
import { planAIGateway } from "#/cli/deploy/aigateway";
import { findAppIdLock, resolveLockedAppIds } from "#/cli/deploy/app-id-lock";
import { planApplication } from "#/cli/deploy/application";
import { applyRemovalPlans, type PlanResults } from "#/cli/deploy/apply-phases";
import { planAuth } from "#/cli/deploy/auth";
import { warnMissingAppId } from "#/cli/deploy/config-id-injector";
import { confirmOrCancel } from "#/cli/deploy/confirm";
import { deployApplicationOf } from "#/cli/deploy/deploy-application";
import { withWorkspaceDeployLock } from "#/cli/deploy/deploy-lock";
import { printDeployLockWait } from "#/cli/deploy/deploy-lock-output";
import { planExecutor } from "#/cli/deploy/executor";
import { planFunctionRegistry } from "#/cli/deploy/function-registry";
import { planIdP } from "#/cli/deploy/idp";
import { applicationOwner } from "#/cli/deploy/label";
import { MANAGED_RESOURCES, managedResourceRef } from "#/cli/deploy/managed-resources";
import { keepProtectedResources, keptResourceLines } from "#/cli/deploy/protected-resources";
import { fetchProtectedResources, type KeptResource } from "#/cli/deploy/protection-label";
import { planPipeline } from "#/cli/deploy/resolver";
import { assertResourcesNotInUse } from "#/cli/deploy/resources-in-use";
import { planSecretManager } from "#/cli/deploy/secret-manager";
import { deployCall, deploySignal, withDeploySignal } from "#/cli/deploy/signal";
import {
  assertStaticWebsiteDeletesNotOffered,
  planStaticWebsite,
} from "#/cli/deploy/staticwebsite";
import { planTailorDBReplication } from "#/cli/deploy/tailordb-replication";
import { planTailorDB } from "#/cli/deploy/tailordb/index";
import { planWorkflow } from "#/cli/deploy/workflow";
import { planWorkflowJobFunctionExecutionPolicy } from "#/cli/deploy/workflow-execution-policy";
import { formatCommandHint } from "#/cli/errors/errors";
import { type CLIWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { type OperatorClient } from "#/cli/platform/client";
import { tryLoadWorkspaceId } from "#/cli/platform/context";
import { untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { type Application, defineApplication } from "#/cli/services/application";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import ml from "#/utils/multiline";
import type { ManagedResourceType } from "#/cli/deploy/managed-resource-type";
import type { DeployLockProgressEvent } from "#/cli/deploy/progress-events";
import type { PlanContext } from "#/cli/deploy/types";

export interface RemoveOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  /**
   * Stops the removal before it starts deleting, rejecting with the signal's reason, and stops a
   * read in flight until then, or a wait for the workspace's deploy lock or a TailorDB migration
   * run. Once it deletes, it goes on to the end. A wait for the CLI's config file stops at once.
   */
  signal?: AbortSignal | undefined;
  /**
   * How long to wait, in milliseconds, while another run holds the workspace's deploy lock or a
   * TailorDB migration run is active (default 0). The removal then fails with `DEPLOY_LOCK_HELD` or
   * `MIGRATION_EXECUTION_ACTIVE`.
   */
  lockWaitTimeout?: number | undefined;
}

/** What {@link remove} removed. */
export type RemoveResult = {
  /** False when nothing was removed, also when the `sdk-keep` label protects every resource left */
  changed: boolean;
  workspaceId: string;
  /** Name of the application whose resources were removed */
  application: string;
  /**
   * False when resources tagged with the application's name were left in place because they carry
   * an application ID this config does not match. Record that ID for the config (in
   * `.github/tailor.lock`, or the config's `id`), or deploy to take them over, then remove again.
   */
  complete: boolean;
  /** The resources the removal deleted, in the order `tailor remove` lists them */
  removed: RemovedResource[];
  /**
   * The resources the removal left in place because the `sdk-keep` label protects them, in the
   * order `tailor remove` lists them; left out when there are none
   */
  kept?: KeptResource[];
  /** What the removal warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
};

/** A resource that `remove()` deleted */
export type RemovedResource = {
  resourceType: ManagedResourceType;
  name: string;
  /** The namespace the resource is in, such as a TailorDB table's */
  namespace?: string;
};

// remove never writes: a config whose id is not recorded yet is removed by
// name, with the same warning deploy prints.
async function resolveRemoveConfigId(config: LoadedConfig): Promise<LoadedConfig> {
  const lock = findAppIdLock(config.path);
  if (lock === null) {
    warnMissingAppId(config.id, config.path);
    return config;
  }
  const plan = await resolveLockedAppIds({
    lock,
    mode: "read",
    entries: [{ configPath: config.path, configId: config.id }],
  });
  return { ...config, id: plan.entries[0]?.id };
}

async function loadOptions(deps: CliDeps, options?: RemoveOptions) {
  const loaded = await loadConfigFile(options?.configPath);
  if (loaded.kind === "workspace") {
    const context = {
      profile: options?.profile,
      workspaceId:
        (await tryLoadWorkspaceId({
          profile: options?.profile,
          workspaceId: options?.workspaceId,
        }).catch(() => undefined)) ?? "<workspace-id>",
    };
    const configArg = formatConfigArg(options?.configPath);
    const deploy = formatCommandHint({
      command: "tailor",
      args: ["deploy", ...recoveryContextArgs(context), ...(configArg ? [configArg] : [])],
    });
    const deleteWorkspace = formatCommandHint({
      command: "tailor",
      args: ["workspace", "delete", ...recoveryContextArgs({ workspaceId: context.workspaceId })],
    });
    throw configKindUnsupportedError(loaded.workspace, {
      message: "tailor remove does not remove the resources of a workspace config.",
      suggestion: `To remove applications or services, remove them from the config and run ${deploy}. To delete the whole workspace, run ${deleteWorkspace}.`,
    });
  }
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options?.profile,
    workspaceId: options?.workspaceId,
    call: deployCall(),
  });
  const config = await resolveRemoveConfigId(loaded.config);
  const application = defineApplication({ config });
  return {
    client,
    workspaceId,
    application,
    config,
  };
}

// Planned deletions in the same order as apply dry-run. Removal never plans custom domains.
const REMOVAL_LISTING_ORDER: ReadonlyArray<ManagedResourceType> = [
  "function_registry",
  "staticwebsite",
  "aigateway",
  "application",
  "tailordb.replication",
  "tailordb.replication_destination",
  "tailordb.service",
  "tailordb.type",
  "tailordb.gql_permission",
  "pipeline.service",
  "pipeline.resolver",
  "executor",
  "workflow",
  "workflow_job_function",
  "workflow_job_function_execution_policy",
  "idp.service",
  "idp.client",
  "auth.service",
  "auth.idp_config",
  "auth.user_profile_config",
  "auth.machine_user",
  "auth.oauth2_client",
  "auth.hook",
  "auth.scim",
  "auth.scim_resource",
  "auth.connection",
  "secret.vault",
  "secret.secret",
];

interface PlannedRemoval {
  removed: RemovedResource[];
  kept: KeptResource[];
  /** The planned deletions as `tailor remove` lists them */
  lines: string[];
}

async function execRemove(
  client: OperatorClient,
  workspaceId: string,
  application: Application,
  config: LoadedConfig,
  confirm?: (removal: PlannedRemoval) => Promise<void>,
): Promise<RemoveResult> {
  // Plan all resources with forRemoval=true
  const owner = applicationOwner(application);
  const ctx: PlanContext = {
    client,
    workspaceId,
    application,
    applications: [deployApplicationOf(application)],
    owner,
    forRemoval: true,
    config,
  };
  // Keyed like `PlannedDeployment` (deploy/apply-phases.ts): adding a resource
  // type there without also adding it here fails to compile.
  const tailorDB = await planTailorDB(ctx);
  const plans = {
    tailorDB,
    tailorDBReplication: await planTailorDBReplication(ctx, tailorDB),
    staticWebsite: await planStaticWebsite(ctx),
    aiGateway: await planAIGateway(ctx),
    idp: await planIdP(ctx),
    auth: await planAuth(ctx),
    pipeline: await planPipeline(ctx),
    app: await planApplication(ctx),
    executor: await planExecutor(ctx),
    workflow: await planWorkflow(client, workspaceId, owner, {}, {}),
    workflowExecutionPolicy: await planWorkflowJobFunctionExecutionPolicy(
      client,
      workspaceId,
      owner,
      {},
    ),
    functionRegistry: await planFunctionRegistry(client, workspaceId, owner, []),
    secretManager: await planSecretManager(ctx),
  } satisfies PlanResults;

  // No cross-deployment pass runs here, so the planned deletions are final once the protected
  // resources are left out.
  const protection = await fetchProtectedResources(client, workspaceId);
  const kept = keepProtectedResources([plans], protection).flat();
  assertStaticWebsiteDeletesNotOffered(plans.staticWebsite);
  await assertResourcesNotInUse({
    deployments: [{ owner, application, applications: ctx.applications, kept, ...plans }],
    command: "remove",
    protection,
    client,
    workspaceId,
  });

  // Resources carrying this application's sdk-name whose sdk-app-id the config
  // does not match, because it holds a different id or none. They are skipped,
  // so removal is not complete.
  const leftBehind = Object.values(plans).some(
    (plan) => "resourceOwners" in plan && plan.resourceOwners.has(application.name),
  );

  const deletions = REMOVAL_LISTING_ORDER.map((resourceType) => ({
    resourceType,
    changeSet: MANAGED_RESOURCES[resourceType].changeSetOf(plans),
  }));
  const removed = deletions.flatMap(({ resourceType, changeSet }) =>
    changeSet.deletes.map((item): RemovedResource => {
      const { namespace, name } = managedResourceRef(resourceType, item);
      return { resourceType, name, ...(namespace !== undefined && { namespace }) };
    }),
  );
  const result = {
    workspaceId,
    application: application.name,
    complete: !leftBehind,
    removed,
    ...(kept.length > 0 && { kept }),
  };
  if (removed.length === 0) {
    return { changed: false, ...result };
  }

  if (confirm) {
    await confirm({
      removed,
      kept,
      lines: deletions.flatMap(({ changeSet }) => changeSet.lines()),
    });
  }

  deploySignal()?.throwIfAborted();
  await applyRemovalPlans(client, plans);

  return { changed: true, ...result };
}

/**
 * Remove all resources managed by the current application.
 * @param options - Remove options
 * @returns Whether anything was removed, the resources it removed, and whether the removal is complete
 */
export async function remove(options?: RemoveOptions): Promise<RemoveResult> {
  return removeWith(defaultCliDeps, options);
}

/**
 * {@link remove} with the given Platform access.
 * @param deps - Platform access
 * @param options - Remove options
 * @returns Whether anything was removed, and whether the removal is complete
 */
export async function removeWith(deps: CliDeps, options?: RemoveOptions): Promise<RemoveResult> {
  return runRemove(deps, options);
}

/** What only the `tailor remove` command adds to a removal: its output and its confirmation. */
interface RemoveAdapter {
  onWaiting?: ((event: DeployLockProgressEvent) => void) | undefined;
  /** Called with the application once its options are loaded, before it plans. */
  onLoaded?: ((application: Application) => void) | undefined;
  confirm?: ((removal: PlannedRemoval) => Promise<void>) | undefined;
}

async function runRemove(
  deps: CliDeps,
  options: RemoveOptions | undefined,
  adapter: RemoveAdapter = {},
): Promise<RemoveResult> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  return withCollectedWarnings(() =>
    withDeploySignal(signal, async () => {
      const { client, workspaceId, application, config } = await loadOptions(deps, options);
      return withWorkspaceDeployLock(
        {
          deps,
          profile: options?.profile,
          client,
          workspaceId,
          operation: "remove",
          lockWaitTimeoutMs: options?.lockWaitTimeout,
          onWaiting: adapter.onWaiting,
        },
        async () => {
          adapter.onLoaded?.(application);
          return execRemove(client, workspaceId, application, config, adapter.confirm);
        },
      );
    }),
  );
}

export const removeCommand = defineAppCommand({
  name: "remove",
  description: "Remove all resources managed by the application from the workspace.",
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
    ...workspaceDeployLockArgs,
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const removal = await runRemove(
        cliDeps(args),
        {
          workspaceId: args["workspace-id"],
          profile: args.profile,
          configPath: args.config,
          lockWaitTimeout: deployLockWaitTimeout(args),
        },
        {
          onWaiting: printDeployLockWait,
          onLoaded: (application) => {
            logger.info(`Planning removal of resources managed by "${application.name}"...`);
            logger.newline();
          },
          confirm: async (planned) => {
            const lines = [...planned.lines, ...keptResourceLines(planned.kept)];
            if (lines.length > 0) logger.log(lines.join("\n"));
            await confirmOrCancel(args.yes ? "yes" : "prompt", {
              question: "Are you sure you want to remove all resources?",
              proceeding: "Removing all resources",
              cancelled: {
                code: "REMOVE_CANCELLED",
                message: "Remove cancelled. No resources were deleted.",
              },
            });
          },
        },
      );

      printMutationResult(removal);
      if (removal.kept && !removal.changed) logger.log(keptResourceLines(removal.kept).join("\n"));
      if (!removal.complete) {
        logger.warn(ml`
        Resources tagged with "${removal.application}" were left in place: they carry an application id this config does not match.
        Record that id for this config (in .github/tailor.lock, or the config's 'id'), or run deploy to take them over first, then remove again.
      `);
        return;
      }
      logger.success(
        removal.kept
          ? `Successfully removed the resources managed by "${removal.application}", except the protected ones listed above.`
          : `Successfully removed all resources managed by "${removal.application}".`,
      );
    }),
});
