import { basename } from "pathe";
import { formatDuration, recoveryContextArgs } from "#/cli/args/args";
import { readStringEnv, withStringEnv, withTargetWorkspaceEnv } from "#/cli/args/env-vars";
import { formatCommandHint } from "#/cli/errors/errors";
import { printTypeDefinitions } from "#/cli/generate/type-definitions-output";
import { getPlatformBaseUrl } from "#/cli/platform/client";
import {
  renderUploadProgress,
  type StaticWebsiteDeployProgressEvent,
} from "#/cli/staticwebsite/deploy";
import { logger } from "#/cli/ui/logger";
import { canPrompt, prompt } from "#/cli/ui/prompt";
import { announceUserDefaults, validateWorkspaceName } from "../workspace/create";
import { workspaceDisplayName } from "../workspace/transform";
import { TAILOR_LOCK_FILENAME } from "./app-id-lock";
import { promptAppIdMove } from "./app-id-move-prompt";
import {
  confirmImportantResourceDeletion,
  confirmMigrationCheckpointRepairs,
  confirmMissingDependentApps,
  confirmOwnerConflict,
  confirmUnmanagedResources,
  confirmWorkspaceTakeover,
  type ConfirmMode,
} from "./confirm";
import { type DeployAdapter, type DeployResult, type DeployRunOptions, runDeploy } from "./deploy";
import { printDeployLockWait } from "./deploy-lock-output";
import { beginConfigEvaluation, sourceApplicationName } from "./deployment-target";
import { printDeploymentPlanTexts } from "./plan-report";
import {
  createMigrationProgressRenderer,
  isTailorDBMigrationProgressEvent,
} from "./tailordb/migration-presenter";
import { formatMigrationSkipSteps } from "./tailordb/migration-skip-steps";
import { findSavedWorkspaceId } from "./workspace-context";
import type { CliDeps } from "#/cli/platform/deps";
import type { PendingConfirmations } from "./pending-confirmations";
import type { DeployProgressEvent, DeployWorkspaceSummary } from "./progress-events";
import type { ReviewDeployPlan } from "./review";
import type {
  MigrationTestPlanInputs,
  TailorDBMigrationTestBaseline,
  TailorDBMigrationTestSnapshots,
} from "./types";
import type { DeployWorkspacePrompts } from "./workspace";

/** Options of `tailor deploy`: a run's options, and whether `--yes` accepts its confirmations. */
export type DeployCLIOptions = DeployRunOptions & { yes?: boolean | undefined };

/** Global CLI arguments a deploy keeps in the commands its errors suggest. */
export interface DeployCLIContext {
  verbose?: boolean | undefined;
}

function workspaceLabel(workspace: DeployWorkspaceSummary): string {
  return `${workspaceDisplayName(workspace)} (${workspace.region}, org: ${workspace.organizationId}, id: ${workspace.id})`;
}

function suggestedWorkspaceName(): string {
  const name = basename(process.cwd())
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return validateWorkspaceName(name) === true ? name : "my-workspace";
}

const createNewWorkspaceSelection = "create-new-workspace";

/** The workspace questions `tailor deploy` asks at a terminal. */
export const deployWorkspacePrompts: DeployWorkspacePrompts = {
  async selectWorkspace(workspaces) {
    const workspaceId = await prompt.select({
      message: "Select a workspace",
      choices: [
        ...workspaces.map((workspace) => ({
          name: workspaceLabel(workspace),
          value: workspace.id,
        })),
        { name: "Create new workspace", value: createNewWorkspaceSelection },
      ],
    });
    return workspaceId === createNewWorkspaceSelection ? undefined : workspaceId;
  },
  selectOrganization: (organizations) =>
    prompt.select({
      message: "Organization",
      choices: organizations.map(({ organizationId, organizationName }) => ({
        name: `${organizationName} (${organizationId})`,
        value: organizationId,
      })),
    }),
  workspaceName: () =>
    prompt.text({
      message: "Workspace name",
      default: suggestedWorkspaceName(),
      validate: validateWorkspaceName,
    }),
  workspaceRegion: (regions) =>
    prompt.select({
      message: "Workspace region",
      choices: regions.map((value) => ({ name: value, value })),
    }),
  confirmCreation: ({ name, region, organizationId, folderId }) => {
    const scope = [
      organizationId ? `organization: ${organizationId}` : undefined,
      folderId ? `folder: ${folderId}` : undefined,
    ].filter((value): value is string => value !== undefined);
    return prompt.confirm({
      message: `Create workspace "${name}" in ${region}${scope.length > 0 ? ` (${scope.join(", ")})` : ""}?`,
      default: true,
    });
  },
};

/** What the progress printer needs to suggest commands for this run. */
export interface DeployProgressPrinterOptions {
  profile?: string | undefined;
}

/**
 * Print a deploy's progress events as `tailor deploy` shows them. Create one per deploy, since it
 * keeps the spinner of the TailorDB migration that is running.
 * @param options - The run's profile, for the commands the lines suggest
 * @returns The progress listener
 */
export function deployProgressPrinter(
  options: DeployProgressPrinterOptions,
): (event: DeployProgressEvent) => void {
  const printMigrationProgress = createMigrationProgressRenderer();
  const uploads = new Map<string, (event: StaticWebsiteDeployProgressEvent) => void>();
  return (event) => {
    if (isTailorDBMigrationProgressEvent(event)) {
      printMigrationProgress(event);
      return;
    }
    switch (event.type) {
      case "workspaceResolved": {
        const { workspace, selection } = event;
        if (selection === "saved") {
          logger.warn(`Using saved workspace selection: ${workspaceLabel(workspace)}`);
        } else if (selection === "created") {
          logger.success(`Created workspace: ${workspaceLabel(workspace)}`);
          logger.info(
            `Reuse this workspace by running ${formatCommandHint({
              command: "tailor",
              args: [
                "deploy",
                ...recoveryContextArgs({ workspaceId: workspace.id, profile: options.profile }),
              ],
            })}`,
          );
          logger.info(`Or set TAILOR_PLATFORM_WORKSPACE_ID=${workspace.id}.`);
        } else {
          logger.info(`Using workspace: ${workspaceLabel(workspace)}`);
        }
        return;
      }
      case "workspaceDefaultsApplied":
        announceUserDefaults({ organizationId: event.organizationId, folderId: event.folderId });
        return;
      case "waitingForDeployLock":
      case "waitingForMigrationRun":
        printDeployLockWait(event);
        return;
      case "cacheCleaned":
        logger.info("Bundle cache cleaned");
        return;
      case "appIdRecorded":
        logger.info(
          event.movedFrom === undefined
            ? `Generated app id for ${event.key}: ${event.id}`
            : `Keeping the app id of ${event.movedFrom} for ${event.key}: ${event.id}`,
        );
        return;
      case "appIdInjected":
        logger.info(`Generated app id and wrote to ${event.configPath}: ${event.id}`);
        return;
      case "appIdMovedToLock":
        logger.info(
          `Moved the app id of ${event.key} from the config into ${TAILOR_LOCK_FILENAME}.`,
        );
        return;
      case "typeDefinitionsGenerated":
        printTypeDefinitions(event.result);
        return;
      case "rebuildingForStaticWebsiteUrls":
        logger.info(
          "A static website was just created; rebuilding so env resolves to its real URL before the rest of this deploy applies.",
        );
        return;
      case "customDomainTransferred":
        logger.info(
          `Custom domain "${event.domain}" was transferred from workspace ${event.sourceWorkspaceId}.`,
        );
        return;
      case "authConnectionCreated":
        logger.info(
          `Connection "${event.name}" was created. Authorize it with:\n` +
            `  tailor authconnection authorize --name ${event.name}\n` +
            `Or via the Console: tailor authconnection open`,
        );
        return;
      case "staticWebsiteUploadProgress": {
        if (logger.jsonMode) return;
        let printUpload = uploads.get(event.staticWebsite);
        if (!printUpload) {
          printUpload = renderUploadProgress();
          uploads.set(event.staticWebsite, printUpload);
        }
        printUpload(event.upload);
        return;
      }
      case "replicationDestinationReady":
        logger.success(`Replication destination "${event.name}" can write to ${event.dataset}.`);
        return;
      case "abortReceived":
        return;
      default:
        event satisfies never;
    }
  };
}

type AskConfirmationsParams = {
  confirmations: PendingConfirmations;
  /** Whether `--yes` accepts every confirmation. */
  yes: boolean;
  /** Whether the run only reports what it would ask. */
  dryRun?: boolean | undefined;
};

/**
 * Ask for the confirmations applying the plans needs; a dry run only reports them.
 * @param params - What to confirm, and whether to prompt, accept, or only report
 * @returns Promise that resolves once every confirmation is accepted
 */
export async function askConfirmations(params: AskConfirmationsParams): Promise<void> {
  const { confirmations, yes, dryRun = false } = params;
  const mode: ConfirmMode = dryRun ? "dry-run" : yes ? "yes" : "prompt";
  await confirmMigrationCheckpointRepairs(
    confirmations.deployments.flatMap(({ checkpointRepairs }) => checkpointRepairs),
    mode,
  );
  await confirmMissingDependentApps(confirmations.missingDependentApps, mode);
  for (const { deployment, conflicts, unmanaged, takeovers } of confirmations.deployments) {
    if (deployment.owner.kind === "workspace") {
      await confirmWorkspaceTakeover(takeovers, mode);
    } else {
      await confirmOwnerConflict(conflicts, deployment.owner.name, mode, deployment.owner.id);
    }
    await confirmUnmanagedResources(unmanaged, sourceApplicationName(deployment.source), mode);
  }
  await confirmImportantResourceDeletion(
    confirmations.deployments.flatMap(({ deletions }) => deletions),
    mode,
  );
}

/**
 * The review of `tailor deploy`: print the plan, then ask for each confirmation it needs, or
 * accept them all with `--yes`.
 * @param yes - Whether `--yes` was given
 * @returns The review
 */
function terminalReview(yes: boolean): ReviewDeployPlan {
  return async ({ confirmations, plans, validationSkipped }) => {
    if (validationSkipped) logger.warn("Client-side validation skipped (--no-validate).");
    printDeploymentPlanTexts(plans);
    await askConfirmations({ confirmations, yes, dryRun: plans.dryRun });
  };
}

function recoveryOutputArgs(cliContext?: DeployCLIContext): readonly string[] {
  return [...(cliContext?.verbose ? ["--verbose"] : []), ...(logger.jsonMode ? ["--json"] : [])];
}

function migrationSkipStepsArgs(options: DeployCLIOptions): readonly string[] {
  const value = formatMigrationSkipSteps(options.migrationSkipSteps);
  return value === undefined ? [] : ["--migration-skip-steps", value];
}

function lockWaitTimeoutArgs(options: DeployCLIOptions): readonly string[] {
  const { lockWaitTimeout } = options;
  if (lockWaitTimeout === undefined) return [];
  const isDefault = lockWaitTimeout === 0 && !readStringEnv("TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT");
  return isDefault ? [] : ["--lock-wait-timeout", formatDuration(lockWaitTimeout)];
}

function retryDeployArgs(
  options: DeployCLIOptions,
  configPaths: readonly string[],
  cliContext?: DeployCLIContext,
): readonly string[] {
  return [
    "deploy",
    "--config",
    configPaths.join(","),
    ...recoveryContextArgs({ profile: options.profile }),
    ...(options.dryRun ? ["--dry-run"] : []),
    ...(options.yes ? ["--yes"] : []),
    ...(options.schemaCheck === false ? ["--no-schema-check"] : []),
    ...migrationSkipStepsArgs(options),
    ...(options.validate === false ? ["--no-validate"] : []),
    ...(options.cache === false ? ["--no-cache"] : []),
    ...(options.cleanCache ? ["--clean-cache"] : []),
    ...lockWaitTimeoutArgs(options),
    ...recoveryOutputArgs(cliContext),
  ];
}

function terminalAdapter(options: DeployCLIOptions, cliContext?: DeployCLIContext): DeployAdapter {
  const interactive = canPrompt();
  return {
    review: terminalReview(options.yes ?? false),
    workspacePrompts: interactive ? deployWorkspacePrompts : undefined,
    confirmAppIdMove: interactive ? promptAppIdMove : undefined,
    rerunArgs: (configPaths) => retryDeployArgs(options, configPaths, cliContext),
    workspaceCommandArgs: [
      ...recoveryContextArgs({ profile: options.profile }),
      ...(cliContext?.verbose ? ["--verbose"] : []),
    ],
    workspaceCommandJson: logger.jsonMode,
    ownCommandGroups: true,
    onProgress: deployProgressPrinter({ profile: options.profile }),
  };
}

function printReclaimedWorkflowRuns(result: DeployResult): void {
  if (result.status === "applied" && result.reclaimedWorkflowRuns) {
    logger.info(
      `Removed the resources of ${result.reclaimedWorkflowRuns} finished \`workflow run\` run(s).`,
    );
  }
}

/**
 * Print a deploy's result: the hooks a dry run would run, the cleanup it did, then the result as
 * JSON in JSON mode, otherwise the success line of an applied deploy. A build-only result prints
 * nothing.
 * @param result - Result of the deploy
 */
export function printDeployResult(result: DeployResult): void {
  if (result.status === "buildOnly") return;
  if (result.status === "dryRun") {
    for (const { application, pluginId } of result.pendingDeployedHooks ?? []) {
      logger.info(
        `Hook to run after apply: "${pluginId}"${application === undefined ? "" : ` (app "${application}")`}`,
      );
    }
    logger.info("Dry run enabled. No changes applied.");
  }
  printReclaimedWorkflowRuns(result);
  if (logger.jsonMode) logger.out(result);
  else if (result.status === "applied") logger.success("Successfully applied changes.");
}

/**
 * Deploy from `tailor deploy`: print the plan and progress, ask at a terminal, and keep the
 * run's global arguments in the commands errors suggest.
 * @param deps - Platform access
 * @param options - Deploy execution options
 * @param cliContext - Global CLI arguments already applied by the command runner
 * @returns The deploy's result, which the command prints with {@link printDeployResult}
 */
export function deployFromCLI(
  deps: CliDeps,
  options: DeployCLIOptions,
  cliContext: DeployCLIContext,
) {
  return withTargetWorkspaceEnv((setTarget) => {
    let evaluatedFor: string | undefined;
    const adapter: DeployAdapter = {
      ...terminalAdapter(options, cliContext),
      evaluateConfigs: async (configPaths, evaluate) => {
        const evaluateForVariable = async () => {
          const configs = await evaluate();
          evaluatedFor = readStringEnv("TAILOR_PLATFORM_WORKSPACE_ID");
          return configs;
        };
        const saved = readStringEnv("TAILOR_PLATFORM_WORKSPACE_ID")
          ? undefined
          : await findSavedWorkspaceId(getPlatformBaseUrl(), configPaths);
        if (!saved) return await evaluateForVariable();
        try {
          return await withStringEnv("TAILOR_PLATFORM_WORKSPACE_ID", saved, evaluateForVariable);
        } catch {
          // The saved workspace can be a deleted one that the config no longer knows.
          beginConfigEvaluation();
          return await evaluateForVariable();
        }
      },
      onWorkspaceResolved: (workspaceId) => {
        setTarget(workspaceId);
        return evaluatedFor !== workspaceId;
      },
    };
    return runDeploy(deps, options, adapter, { loadApplications: logger.jsonMode });
  });
}

interface MigrationTestDeployInputs extends MigrationTestPlanInputs {
  testAgain: string;
}

async function deployMigrationTest(
  deps: CliDeps,
  options: DeployCLIOptions,
  migrationTest: MigrationTestDeployInputs,
) {
  const result = await runDeploy(deps, options, terminalAdapter(options), {
    migrationTest,
    skipDeployedHooks: true,
  });
  printReclaimedWorkflowRuns(result);
  return result;
}

/**
 * Deploy TailorDB baseline snapshots for an isolated migration test.
 * @param deps - Platform access
 * @param options - Deploy execution options
 * @param baselines - Baseline snapshots keyed by TailorDB namespace
 * @param baselineSnapshots - All schema snapshots that must match the source before data loading
 * @param testAgain - What to do after a failure, in place of deploying again
 * @returns Deploy result
 */
export function deployMigrationTestBaseline(
  deps: CliDeps,
  options: DeployCLIOptions,
  baselines: ReadonlyMap<string, TailorDBMigrationTestBaseline>,
  baselineSnapshots: TailorDBMigrationTestSnapshots,
  testAgain: string,
) {
  return deployMigrationTest(deps, options, {
    migrationTestBaselines: baselines,
    migrationTestSnapshots: baselineSnapshots,
    testAgain,
  });
}

/**
 * Deploy pending migrations without emitting deploy's standalone result payload.
 * @param deps - Platform access
 * @param options - Deploy execution options
 * @param snapshots - Final committed snapshots keyed by TailorDB namespace
 * @param testAgain - What to do after a failure, in place of deploying again
 * @param machineUser - Machine user that runs the migration scripts in place of the configured one
 * @returns Deploy result
 */
export function deployMigrationTestTarget(
  deps: CliDeps,
  options: DeployCLIOptions,
  snapshots: TailorDBMigrationTestSnapshots,
  testAgain: string,
  machineUser?: string,
) {
  return deployMigrationTest(deps, options, {
    migrationTestSnapshots: snapshots,
    testAgain,
    migrationMachineUserOverride: machineUser,
  });
}
