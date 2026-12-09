import * as fs from "node:fs";
import * as path from "pathe";
import { recoveryContextArgs } from "#/cli/args/args";
import { parseBoolean } from "#/cli/args/parse-boolean";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { type LoadedConfigFile, tailorDBTypeNameGroupsOf } from "#/cli/config/config-loader";
import { beginUserModuleRun } from "#/cli/config/user-modules";
import { CLIError, internalError } from "#/cli/errors/errors";
import {
  getOrNull,
  hasStaticWebsiteUrlPlaceholder,
  isRequestFailure,
  staticWebsiteNameFromPlaceholder,
  type OperatorClient,
} from "#/cli/platform/client";
import { type ConfigServices } from "#/cli/services/application";
import {
  assertUniqueTailorDBTypeNamesWithExternal,
  type AssertUniqueTailorDBTypeNamesWithExternalArgs,
} from "#/cli/services/tailordb/type-name-validation";
import { withSpan } from "#/cli/telemetry/index";
import { logger } from "#/cli/ui/logger";
import { reclaimFinishedWorkflowRuns } from "#/cli/workflow/workflow-run";
import { listEnvOverrides } from "#/parser/app-config/config-export";
import { beginWaitPointScope } from "#/utils/wait-point-registry";
import { workspaceTrn } from "../workspace/expiry";
import { planAIGateway } from "./aigateway";
import { applicationLabelLimitError, planApplication } from "./application";
import {
  applyPrerequisiteResources,
  applyRemainingResources,
  deploymentPlanResults,
  preflightAllTailorDB,
  type PlannedDeployment,
  type RemainingApplyResult,
  type ReusablePlanKind,
} from "./apply-phases";
import { planAuth } from "./auth";
import { collectHttpAdapterScripts, mergeBundledScripts } from "./bundled-scripts";
import { type PlanSummary } from "./change-set";
import {
  confirmImportantResourceDeletion,
  confirmMigrationCheckpointRepairs,
  confirmMissingDependentApps,
  confirmOwnerConflict,
  confirmUnmanagedResources,
  confirmWorkspaceTakeover,
  type ConfirmMode,
  type ImportantResourceDeletion,
  type MissingDependentApp,
  type TakeoverConfirmation,
  type WorkspaceTakeover,
} from "./confirm";
import { assertNoSingleRunTransferHandoff } from "./custom-domain-transfer-guard";
import { assertResourcesFromOwnConfig } from "./define-app-guard";
import { fetchMissingDependentApps } from "./dependency-records";
import {
  collectDeployedHooks,
  deployedHookLabel,
  deployedHookLoadFailure,
  type DeployedHookOutput,
  loadDeployedTargets,
  runDeployedHooks,
} from "./deployed-hooks";
import {
  buildDeploymentTargets,
  loadDeployConfigs,
  loadedSettings,
  parseDeployConfigPaths,
  sourceApplicationName,
  sourcePath,
  type BuiltDeploymentTarget,
} from "./deployment-target";
import {
  assertRecordableDependencies,
  collectDependentApps,
  collectEventSubscriptions,
  collectWorkflowJobPublishEvents,
  ownedSubscriptions,
  subscribedAuthServices,
  subscribedIdps,
  subscribedResolvers,
  subscribedResourceKeys,
  subscribedTailorDBTables,
  subscribedWorkflows,
  type EventSubscription,
} from "./event-subscriptions";
import { planExecutor } from "./executor";
import {
  collectFunctionEntries,
  collectUnchangedWorkflowJobs,
  filterBundledWorkflowJobs,
  planFunctionRegistry,
} from "./function-registry";
import { planIdP } from "./idp";
import {
  applicationIdOf,
  buildMetaRequest,
  type DeployOwner,
  hasMatchingSdkVersion,
  isOwnedBy,
  labelCountViolation,
  resourceTrn,
  sdkNameLabelKey,
  sdkVersionLabelKey,
  sdkVersionLabelValue,
  writeMetadataLabelsDirect,
} from "./label";
import { MANAGED_RESOURCE_LABELS } from "./managed-resource-type";
import {
  assertUniqueGlobalResourceNames,
  collectImportantResourceDeletions,
  collectOwnerConflicts,
  collectTakeovers,
  collectUnmanagedResources,
  dropCrossDeploymentManagedDeletes,
  scheduleRenamedAppDeletes,
} from "./managed-resources";
import { createMetadataLookupClient } from "./metadata-lookup";
import { printDeploymentPlans, type PrintDeploymentPlansOptions } from "./plan-report";
import { planPipeline } from "./resolver";
import { assertResourcesNotInUse } from "./resources-in-use";
import { planSecretManager } from "./secret-manager";
import { planStaticWebsite } from "./staticwebsite";
import { planTailorDB } from "./tailordb";
import { planTailorDBReplication } from "./tailordb-replication";
import {
  assertSkipNamespacesKnown,
  formatMigrationSkipSteps,
} from "./tailordb/migration-skip-steps";
import { validatePlans } from "./validate-plan";
import {
  collectVisibleIdpNames,
  collectVisibleResolverNamespaces,
  collectVisibleTailorDBTypeNamespaces,
} from "./visible-resources";
import { planWorkflow } from "./workflow";
import { planWorkflowJobFunctionExecutionPolicy } from "./workflow-execution-policy";
import { resolveDeployWorkspace } from "./workspace";
import type { DeployedApplication } from "#/plugin/types";
import type { DeployApplication } from "./deploy-application";
import type {
  PlanContext,
  TailorDBMigrationTestBaseline,
  TailorDBMigrationTestSnapshots,
} from "./types";

export interface DeployOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  dryRun?: boolean | undefined;
  yes?: boolean | undefined;
  /** **Beta:** This API may change in future releases. */
  noSchemaCheck?: boolean | undefined;
  /**
   * Steps of an in-progress multi-step migration to skip, keyed by namespace.
   *
   * **Beta:** This API may change in future releases.
   */
  migrationSkipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  noValidate?: boolean | undefined;
  noCache?: boolean | undefined;
  cleanCache?: boolean | undefined;
  createWorkspace?: boolean | undefined;
  workspaceName?: string | undefined;
  workspaceRegion?: string | undefined;
  organizationId?: string | undefined;
  folderId?: string | undefined;
  // NOTE(remiposo): This could potentially be exposed as a CLI option.
  buildOnly?: boolean | undefined;
}

interface DeployCLIContext {
  verbose?: boolean | undefined;
  json?: boolean | undefined;
}

interface DeployInternalContext {
  migrationTestBaselines?: ReadonlyMap<string, TailorDBMigrationTestBaseline> | undefined;
  migrationTestSnapshots?: TailorDBMigrationTestSnapshots | undefined;
  migrationMachineUserOverride?: string | undefined;
  loadApplications?: boolean | undefined;
  skipDeployedHooks?: boolean | undefined;
}

// None of these resource kinds can embed `env` or this run's rebuilt bundle
// content, so the conditional rebuild in `deployInternal` reuses each one's
// plan result from before the rebuild instead of re-planning it.
const REUSABLE_ON_REBUILD_KINDS: ReadonlySet<ReusablePlanKind> = new Set([
  "tailorDB",
  "secretManager",
  "aiGateway",
  "tailorDBReplication",
  "staticWebsite",
  "workflowExecutionPolicy",
  "idp",
  "auth",
]);

function collectExpectedLocalStaticWebsiteNames(
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): ReadonlySet<string> {
  const websiteNames = new Set<string>();
  for (const target of targets) {
    for (const website of target.application.staticWebsiteServices) {
      websiteNames.add(website.name);
    }
  }
  return websiteNames;
}

// Same set as collectExpectedLocalStaticWebsiteNames, read from the loaded
// configs so it is available before any of them is bundled.
export function collectExpectedLocalStaticWebsiteNamesFromConfigs(
  configs: ReadonlyArray<LoadedConfigFile>,
): ReadonlySet<string> {
  const websiteNames = new Set<string>();
  for (const entry of configs) {
    for (const website of loadedSettings(entry).staticWebsites ?? []) {
      websiteNames.add(website.name);
    }
  }
  return websiteNames;
}

type ForceApplyConfig = {
  application: Readonly<ConfigServices>;
  applications: ReadonlyArray<Pick<DeployApplication, "name" | "subgraphs">>;
};

/**
 * Detect whether any resource owned by this config was last applied by a
 * different SDK version, in which case every resource is re-applied.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param owner - Owner of the resources the deploy manages
 * @param config - Services and applications the config deploys
 * @param functionEntries - Function registry entries of the config
 * @returns True when an owned resource carries a different sdk-version label
 */
export async function shouldForceApplyAll(
  client: OperatorClient,
  workspaceId: string,
  owner: DeployOwner,
  config: ForceApplyConfig,
  functionEntries: ReadonlyArray<{ name: string }>,
) {
  const { application, applications } = config;
  const managedByOwner = (labels: Record<string, string>) =>
    owner.kind === "workspace" ? isOwnedBy(labels, owner) : labels[sdkNameLabelKey] === owner.name;
  const candidateTrns = new Set<string>();

  for (const app of applications) {
    if (app.subgraphs.length > 0) {
      candidateTrns.add(resourceTrn(workspaceId, "application", app.name));
    }
  }
  application.staticWebsiteServices.forEach((website) => {
    candidateTrns.add(resourceTrn(workspaceId, "staticwebsite", website.name));
  });
  application.aiGatewayServices.forEach((gateway) => {
    candidateTrns.add(resourceTrn(workspaceId, "aigateway", gateway.name));
  });
  application.dbReplicationDestinations.forEach((destination) => {
    candidateTrns.add(
      resourceTrn(workspaceId, "tailordb_replication_destination", destination.name),
    );
  });
  application.dbReplications.forEach((replication) => {
    candidateTrns.add(resourceTrn(workspaceId, "tailordb_replication", replication.name));
  });
  application.resolverServices.forEach((pipeline) => {
    candidateTrns.add(resourceTrn(workspaceId, "pipeline", pipeline.namespace));
  });
  application.idpServices.forEach((idp) => {
    candidateTrns.add(resourceTrn(workspaceId, "idp", idp.name));
  });
  application.authServices.forEach((authService) => {
    candidateTrns.add(resourceTrn(workspaceId, "auth", authService.config.name));
  });
  Object.values(application.executorService?.executors ?? {}).forEach((executor) => {
    candidateTrns.add(resourceTrn(workspaceId, "executor", executor.name));
  });
  Object.values(application.workflowService?.workflows ?? {}).forEach((workflow) => {
    candidateTrns.add(resourceTrn(workspaceId, "workflow", workflow.name));
  });
  application.tailorDBServices.forEach((service) => {
    candidateTrns.add(resourceTrn(workspaceId, "tailordb", service.namespace));
  });
  application.secrets.forEach((vault) => {
    candidateTrns.add(resourceTrn(workspaceId, "vault", vault.vaultName));
  });
  functionEntries.forEach((entry) => {
    candidateTrns.add(resourceTrn(workspaceId, "function_registry", entry.name));
  });
  const [anyTrn] = candidateTrns;
  if (anyTrn === undefined) {
    return false;
  }
  const desiredLabels = (await buildMetaRequest({ trn: anyTrn, owner })).labels;

  const results = await Promise.allSettled(
    [...candidateTrns].map((trn) =>
      getOrNull(async () => {
        const { metadata } = await client.getMetadata({ trn });
        return metadata;
      }),
    ),
  );

  const hasMismatch = results.some(
    (result) =>
      result.status === "fulfilled" &&
      result.value != null &&
      managedByOwner(result.value.labels) &&
      !hasMatchingSdkVersion(result.value.labels, desiredLabels),
  );
  if (hasMismatch) {
    return true;
  }
  const failure = results.find((result) => result.status === "rejected");
  if (failure) {
    throw failure.reason;
  }
  return false;
}

type DeployRunPlanInputs = Pick<
  PlanContext,
  | "expectedLocalStaticWebsiteNames"
  | "externalAuthIdpConfigNames"
  | "plannedMachineUsers"
  | "runAppIds"
> & {
  /** Every event subscription in the run, resolved to its declaring config. */
  eventSubscriptions: ReadonlyArray<EventSubscription>;
};

type PlanDeploymentTargetParams = {
  target: BuiltDeploymentTarget;
  targets: ReadonlyArray<BuiltDeploymentTarget>;
  runInputs: DeployRunPlanInputs;
  client: OperatorClient;
  workspaceId: string;
  noSchemaCheck: boolean | undefined;
  migrationSkipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  migrationRecoveryProfile?: string | undefined;
  migrationTestBaselines?: ReadonlyMap<string, TailorDBMigrationTestBaseline> | undefined;
  migrationTestSnapshots?: TailorDBMigrationTestSnapshots | undefined;
  migrationMachineUserOverride?: string | undefined;
  /** Resource kinds to reuse from `previous` instead of re-planning. */
  skip?: ReadonlySet<ReusablePlanKind> | undefined;
  /** This target's own plan result from before the rebuild, source for `skip` reuse. */
  previous?: PlannedDeployment | undefined;
};

type ConfirmDeploymentPlansParams = {
  deployments: ReadonlyArray<PlannedDeployment>;
  yes: boolean;
  dryRun?: boolean | undefined;
  /** Applications recorded as dependencies but absent from this deploy. */
  missingDependentApps?: MissingDependentApp[] | undefined;
  /** Deployments already confirmed in this run; what they ask about is not asked again. */
  confirmedDeployments?: ReadonlyArray<PlannedDeployment> | undefined;
};

type ReviewDeploymentPlansParams = ConfirmDeploymentPlansParams &
  Pick<PrintDeploymentPlansOptions, "pendingDeployedHooks"> & {
    noValidate?: boolean | undefined;
  };

type PlanDeploymentTargetsParams = {
  targets: ReadonlyArray<BuiltDeploymentTarget>;
  runInputs: DeployRunPlanInputs;
  client: OperatorClient;
  workspaceId: string;
  noSchemaCheck: boolean | undefined;
  migrationSkipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  migrationRecoveryProfile?: string | undefined;
  migrationTestBaselines?: ReadonlyMap<string, TailorDBMigrationTestBaseline> | undefined;
  migrationTestSnapshots?: TailorDBMigrationTestSnapshots | undefined;
  migrationMachineUserOverride?: string | undefined;
  planTarget?: ((params: PlanDeploymentTargetParams) => Promise<PlannedDeployment>) | undefined;
  /** Resource kinds to reuse from `previousDeployments` instead of re-planning. */
  skip?: ReadonlySet<ReusablePlanKind> | undefined;
  /** Prior plan results, matched to targets by config path, source for `skip` reuse. */
  previousDeployments?: ReadonlyArray<PlannedDeployment> | undefined;
};

function recoveryOutputArgs(cliContext?: DeployCLIContext): readonly string[] {
  return [
    ...(cliContext?.verbose ? ["--verbose"] : []),
    ...(cliContext?.json || logger.jsonMode ? ["--json"] : []),
  ];
}

function migrationSkipStepsArgs(options: DeployOptions | undefined): readonly string[] {
  const value = formatMigrationSkipSteps(options?.migrationSkipSteps);
  return value === undefined ? [] : ["--migration-skip-steps", value];
}

function retryDeployArgs(
  options: DeployOptions | undefined,
  configPaths: readonly string[],
  cliContext?: DeployCLIContext,
): readonly string[] {
  return [
    "deploy",
    "--config",
    configPaths.join(","),
    ...recoveryContextArgs({ profile: options?.profile }),
    ...(options?.dryRun ? ["--dry-run"] : []),
    ...(options?.yes ? ["--yes"] : []),
    ...(options?.noSchemaCheck ? ["--no-schema-check"] : []),
    ...migrationSkipStepsArgs(options),
    ...(options?.noValidate ? ["--no-validate"] : []),
    ...(options?.noCache ? ["--no-cache"] : []),
    ...(options?.cleanCache ? ["--clean-cache"] : []),
    ...recoveryOutputArgs(cliContext),
  ];
}

function workspaceRecoveryArgs(
  options: DeployOptions | undefined,
  cliContext?: DeployCLIContext,
): readonly string[] {
  return [
    ...recoveryContextArgs({ profile: options?.profile }),
    ...(cliContext?.verbose ? ["--verbose"] : []),
  ];
}

function collectPlannedExternalTailorDBServices(
  target: BuiltDeploymentTarget,
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): ConfigServices["tailorDBServices"] {
  const externalNamespaces = new Set(target.application.externalTailorDBNamespaces);
  if (externalNamespaces.size === 0) {
    return [];
  }

  return targets.flatMap((candidate) =>
    candidate.application.tailorDBServices.filter((service) =>
      externalNamespaces.has(service.namespace),
    ),
  );
}

type AssertUniqueTargetTailorDBTypeNamesParams = {
  client: OperatorClient;
  workspaceId: string;
  target: BuiltDeploymentTarget;
  targets: ReadonlyArray<BuiltDeploymentTarget>;
  /** The target's TailorDB services, with a migration test's snapshot tables in place of the local ones. */
  tailorDBServices: AssertUniqueTailorDBTypeNamesWithExternalArgs["tailorDBServices"];
};

/**
 * Assert a target's TailorDB table names are unique where its config requires: across every
 * namespace a `defineConfig()` config sees, or across the namespaces each application of a
 * workspace config lists.
 * @param params - The target, the run's targets, and the services to check
 * @returns Resolves when the names are unique
 */
export async function assertUniqueTargetTailorDBTypeNames(
  params: AssertUniqueTargetTailorDBTypeNamesParams,
): Promise<void> {
  const { client, workspaceId, target, targets, tailorDBServices } = params;
  await assertUniqueTailorDBTypeNamesWithExternal({
    client,
    workspaceId,
    tailorDBServices,
    externalTailorDBNamespaces: target.application.externalTailorDBNamespaces,
    plannedExternalTailorDBServices: collectPlannedExternalTailorDBServices(target, targets),
    groups:
      target.source.kind === "workspace"
        ? tailorDBTypeNameGroupsOf(target.source.workspace)
        : undefined,
  });
}

export function collectExternalAuthIdpConfigNames(
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): ReadonlyMap<string, string | undefined> {
  const idpConfigNames = new Map<string, string | undefined>();
  for (const authService of targets.flatMap((target) => target.application.authServices)) {
    const { name } = authService.config;
    const idpConfigName = authService.config.idProvider?.name;
    if (idpConfigNames.has(name) && idpConfigNames.get(name) !== idpConfigName) {
      const label = MANAGED_RESOURCE_LABELS["auth.service"];
      throw CLIError({
        code: "AUTH_NAMESPACE_CONFLICT",
        message:
          `${label} "${name}" is defined by multiple config files with different IdP configs. ` +
          `${label} names must be unique across all configs in a single deploy.`,
      });
    }
    idpConfigNames.set(name, idpConfigName);
  }
  return idpConfigNames;
}

export function collectPlannedMachineUsers(
  targets: ReadonlyArray<BuiltDeploymentTarget>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const machineUsers = new Map<string, Set<string>>();
  for (const authService of targets.flatMap((target) => target.application.authServices)) {
    const { name } = authService.config;
    const names = machineUsers.get(name) ?? new Set<string>();
    for (const machineUserName of Object.keys(authService.config.machineUsers ?? {})) {
      names.add(machineUserName);
    }
    machineUsers.set(name, names);
  }
  return machineUsers;
}

function collectDeployRunPlanInputs(
  targets: ReadonlyArray<BuiltDeploymentTarget>,
  writes: boolean,
): DeployRunPlanInputs {
  const eventSubscriptions = collectEventSubscriptions(targets);
  assertRecordableDependencies(eventSubscriptions, writes);
  return {
    eventSubscriptions,
    runAppIds: new Set(
      targets.map((target) => applicationIdOf(target.owner)).filter((id) => id !== undefined),
    ),
    expectedLocalStaticWebsiteNames: collectExpectedLocalStaticWebsiteNames(targets),
    externalAuthIdpConfigNames: collectExternalAuthIdpConfigNames(targets),
    plannedMachineUsers: collectPlannedMachineUsers(targets),
  };
}

async function planDeploymentTarget(
  params: PlanDeploymentTargetParams,
): Promise<PlannedDeployment> {
  const {
    target,
    targets,
    runInputs,
    client,
    workspaceId,
    noSchemaCheck,
    migrationSkipSteps,
    migrationRecoveryProfile,
    migrationTestBaselines,
    migrationTestSnapshots,
    migrationMachineUserOverride,
    skip,
    previous,
  } = params;
  const {
    config,
    application,
    applications,
    owner,
    workflowBuildResult,
    httpAdapterBuildResult,
    bundledScripts,
  } = target;
  const owned = ownedSubscriptions(runInputs.eventSubscriptions, target);

  const migrationTestServices = application.tailorDBServices.map((service) => {
    const snapshot = migrationTestSnapshots?.get(service.namespace);
    return snapshot ? { ...service, types: snapshot.tables, typeSourceInfo: {} } : service;
  });
  if (!(skip?.has("tailorDB") && previous)) {
    await withSpan("plan.validateTailorDBTypeNames", () =>
      assertUniqueTargetTailorDBTypeNames({
        client,
        workspaceId,
        target,
        targets,
        tailorDBServices: migrationTestServices,
      }),
    );
  }

  const workflowService = application.workflowService;
  const bundledWorkflowJobs = filterBundledWorkflowJobs(
    workflowService?.jobs ?? [],
    workflowBuildResult?.usedJobNames ?? [],
  );
  const functionEntries = collectFunctionEntries(application, bundledWorkflowJobs, bundledScripts);
  // Reused as-is on a rebuild's replan -- see `PlannedDeployment.forceApplyAll`'s
  // doc comment for why recomputing it there is unsafe.
  const forceApplyAll = previous
    ? previous.forceApplyAll
    : await withSpan("plan.detectSdkVersionChange", () =>
        shouldForceApplyAll(client, workspaceId, owner, target, functionEntries),
      );

  return withSpan("plan", async () => {
    const tailorDBTypeNamespaces = collectVisibleTailorDBTypeNamespaces(target, targets);
    const resolverNamespaces = collectVisibleResolverNamespaces(target, targets);
    const idpNames = collectVisibleIdpNames(target, targets);
    const ctx: PlanContext = {
      client,
      workspaceId,
      application,
      applications,
      owner,
      forRemoval: false,
      config,
      envOverrides: target.envOverrides,
      noSchemaCheck,
      migrationSkipSteps,
      migrationRecoveryProfile,
      migrationTestBaselines,
      migrationTestSnapshots,
      migrationMachineUserOverride,
      forceApplyAll,
      ...runInputs,
      idpUserTriggerTargets: subscribedIdps(owned),
      authAccessTokenTriggerTargets: subscribedAuthServices(owned),
      executorUsedTailorDBTables: subscribedTailorDBTables(owned),
      executorUsedResolvers: subscribedResolvers(owned),
      dependentApps: collectDependentApps(owned),
      tailorDBTypeNamespaces,
      resolverNamespaces,
      idpNames,
    };
    const functionRegistry = await withSpan("plan.functionRegistry", () =>
      planFunctionRegistry(
        client,
        workspaceId,
        owner,
        functionEntries,
        previous?.functionRegistry.existingMap,
        target.applications,
      ),
    );
    const unchangedWorkflowJobs = collectUnchangedWorkflowJobs(functionRegistry.changeSet);
    const tailorDBPlan =
      skip?.has("tailorDB") && previous
        ? Promise.resolve(previous.tailorDB)
        : withSpan("plan.tailorDB", () => planTailorDB(ctx));
    const [
      tailorDB,
      tailorDBReplication,
      staticWebsite,
      aiGateway,
      idp,
      auth,
      pipeline,
      app,
      executor,
      workflow,
      workflowExecutionPolicy,
      secretManager,
    ] = await Promise.all([
      tailorDBPlan,
      skip?.has("tailorDBReplication") && previous
        ? previous.tailorDBReplication
        : tailorDBPlan.then((plan) =>
            withSpan("plan.tailorDBReplication", () => planTailorDBReplication(ctx, plan)),
          ),
      skip?.has("staticWebsite") && previous
        ? previous.staticWebsite
        : withSpan("plan.staticWebsite", () => planStaticWebsite(ctx)),
      skip?.has("aiGateway") && previous
        ? previous.aiGateway
        : withSpan("plan.aiGateway", () => planAIGateway(ctx)),
      skip?.has("idp") && previous ? previous.idp : withSpan("plan.idp", () => planIdP(ctx)),
      skip?.has("auth") && previous ? previous.auth : withSpan("plan.auth", () => planAuth(ctx)),
      withSpan("plan.pipeline", () =>
        planPipeline(
          ctx,
          previous && {
            existingServices: previous.pipeline.existingServices,
            existingResolvers: previous.pipeline.existingResolvers,
          },
        ),
      ),
      withSpan("plan.application", () =>
        planApplication(
          ctx,
          httpAdapterBuildResult,
          previous && {
            existingApplications: previous.app.existingApplications,
            existingLabels: previous.app.existingLabels,
          },
        ),
      ),
      withSpan("plan.executor", () => planExecutor(ctx, previous?.executor)),
      withSpan("plan.workflow", () =>
        planWorkflow(
          client,
          workspaceId,
          owner,
          workflowService?.workflows ?? {},
          workflowBuildResult?.mainJobDeps ?? {},
          unchangedWorkflowJobs,
          {
            ...subscribedWorkflows(owned),
            jobPublishEvents: collectWorkflowJobPublishEvents(target),
            dependentApps: ctx.dependentApps,
            runAppIds: ctx.runAppIds,
          },
          previous && {
            existingJobFunctions: previous.workflow.existingJobFunctions,
            existingWorkflows: previous.workflow.existingWorkflows,
          },
        ),
      ),
      skip?.has("workflowExecutionPolicy") && previous
        ? previous.workflowExecutionPolicy
        : withSpan("plan.workflowExecutionPolicy", () =>
            planWorkflowJobFunctionExecutionPolicy(
              client,
              workspaceId,
              owner,
              config.workflow?.executionPolicies ?? {},
            ),
          ),
      skip?.has("secretManager") && previous
        ? previous.secretManager
        : withSpan("plan.secretManager", () => planSecretManager(ctx)),
    ]);

    return {
      source: target.source,
      application,
      envOverrides: target.envOverrides,
      applications,
      owner,
      forceApplyAll,
      functionRegistry,
      tailorDB,
      tailorDBReplication,
      staticWebsite,
      aiGateway,
      idp,
      auth,
      pipeline,
      app,
      executor,
      workflow,
      workflowExecutionPolicy,
      secretManager,
    };
  });
}

export async function planDeploymentTargets(
  params: PlanDeploymentTargetsParams,
): Promise<PlannedDeployment[]> {
  const { targets, planTarget = planDeploymentTarget, previousDeployments, ...planParams } = params;
  const previousByConfigPath = new Map(
    previousDeployments?.map((deployment) => [sourcePath(deployment.source), deployment]),
  );
  return Promise.all(
    targets.map((target) =>
      planTarget({
        ...planParams,
        target,
        targets,
        previous: previousByConfigPath.get(sourcePath(target.source)),
      }),
    ),
  );
}

function deletionKey(resource: Pick<ImportantResourceDeletion, "resourceType" | "resourceName">) {
  return JSON.stringify([resource.resourceType, resource.resourceName]);
}

function confirmationKey(deployment: PlannedDeployment, item: object): string {
  return JSON.stringify([sourcePath(deployment.source), item]);
}

function collectConfirmations(
  deployment: PlannedDeployment,
  confirmed: ReadonlySet<string> = new Set(),
) {
  const results = deploymentPlanResults(deployment);
  const isNew = (item: object) => !confirmed.has(confirmationKey(deployment, item));
  return {
    checkpointRepairs: deployment.tailorDB.context.checkpointRepairs.filter(isNew),
    conflicts: collectOwnerConflicts(results).filter(isNew),
    unmanaged: collectUnmanagedResources(results).filter(isNew),
    takeovers: collectTakeovers(results).filter(isNew),
    importantDeletions: collectImportantResourceDeletions(results, deployment.owner).filter(isNew),
  };
}

export async function confirmDeploymentPlans(params: ConfirmDeploymentPlansParams): Promise<void> {
  const {
    deployments,
    yes,
    dryRun = false,
    missingDependentApps = [],
    confirmedDeployments = [],
  } = params;
  const mode: ConfirmMode = dryRun ? "dry-run" : yes ? "yes" : "prompt";
  const confirmed = new Set(
    confirmedDeployments.flatMap((deployment) =>
      Object.values(collectConfirmations(deployment))
        .flat()
        .map((item) => confirmationKey(deployment, item)),
    ),
  );
  const pending = deployments.map((deployment) => ({
    deployment,
    ...collectConfirmations(deployment, confirmed),
  }));

  await confirmMigrationCheckpointRepairs(
    pending.flatMap((confirmations) => confirmations.checkpointRepairs),
    mode,
  );
  await confirmMissingDependentApps(missingDependentApps, mode);
  const remainingDeletions: ImportantResourceDeletion[] = [];
  for (const { deployment, conflicts, unmanaged, takeovers, importantDeletions } of pending) {
    const split = splitTakeoverDeletions(takeovers, importantDeletions);
    remainingDeletions.push(...split.remaining);
    if (deployment.owner.kind === "workspace") {
      await confirmWorkspaceTakeover(split.takeovers, mode);
    } else {
      await confirmOwnerConflict(conflicts, deployment.owner.name, mode, deployment.owner.id);
    }
    await confirmUnmanagedResources(unmanaged, sourceApplicationName(deployment.source), mode);
  }
  await confirmImportantResourceDeletion(remainingDeletions, mode);
}

type SplitTakeoverDeletions = {
  takeovers: TakeoverConfirmation[];
  remaining: ImportantResourceDeletion[];
};

function splitTakeoverDeletions(
  takeovers: ReadonlyArray<WorkspaceTakeover>,
  importantDeletions: ReadonlyArray<ImportantResourceDeletion>,
): SplitTakeoverDeletions {
  const deletedByTakeover = new Set(
    takeovers.filter(({ action }) => action === "delete").map(deletionKey),
  );
  const covered = (deletion: ImportantResourceDeletion) =>
    deletedByTakeover.has(deletionKey(deletion)) ||
    (deletion.parent !== undefined && deletedByTakeover.has(deletionKey(deletion.parent)));
  return {
    takeovers: takeovers.map((takeover) => {
      if (takeover.action !== "delete") return takeover;
      const key = deletionKey(takeover);
      return {
        ...takeover,
        losesData: importantDeletions.some((deletion) => deletionKey(deletion) === key),
        nestedDeletions: importantDeletions.filter(
          (deletion) => deletion.parent && deletionKey(deletion.parent) === key,
        ),
      };
    }),
    remaining: importantDeletions.filter((deletion) => !covered(deletion)),
  };
}

/**
 * Validate and print the plan, then ask for the confirmations it needs, so
 * each one is answered with the whole plan in view.
 * @param params - Deployments to review, and how to confirm them
 * @returns Summary of the printed plan
 */
async function reviewDeploymentPlans(params: ReviewDeploymentPlansParams): Promise<PlanSummary> {
  const { deployments, dryRun, noValidate, pendingDeployedHooks, missingDependentApps } = params;
  if (noValidate) {
    logger.warn("Client-side validation skipped (--no-validate).");
  } else {
    await validatePlans(
      deployments.map((deployment) => ({
        application: sourceApplicationName(deployment.source),
        results: deploymentPlanResults(deployment),
      })),
    );
  }
  const summary = printDeploymentPlans(deployments, {
    dryRun,
    pendingDeployedHooks,
    missingDependentApps,
  });
  await withSpan("confirm", () => confirmDeploymentPlans(params));
  return summary;
}

/**
 * Check whether `env` still holds a static website URL placeholder this same
 * deploy is expected to resolve, once the site it names exists.
 *
 * A placeholder naming a site outside `expectedLocalStaticWebsiteNames` (a
 * typo, or a site no config in this run declares) can never resolve here --
 * rebuilding for it would just repeat the same lookup failure and warning a
 * second time, so only a placeholder this deploy's own static websites can
 * satisfy triggers the rebuild.
 * @param deployments - Planned deployments to inspect
 * @param expectedLocalStaticWebsiteNames - Static website names declared by any config in this deploy run
 * @returns True when rebuilding now would actually resolve something
 */
export function needsEnvRebuild(
  deployments: ReadonlyArray<PlannedDeployment>,
  expectedLocalStaticWebsiteNames: ReadonlySet<string>,
): boolean {
  return deployments.some((deployment) =>
    [
      deployment.application.env,
      ...listEnvOverrides(deployment.envOverrides).map(({ env }) => env),
    ].some((env) =>
      Object.values(env).some(
        (value) =>
          hasStaticWebsiteUrlPlaceholder(value) &&
          expectedLocalStaticWebsiteNames.has(staticWebsiteNameFromPlaceholder(value)),
      ),
    ),
  );
}

/**
 * Fail the deploy if `env` still holds an unresolved static website
 * placeholder after the rebuild meant to resolve it (e.g. the platform
 * hasn't assigned the site's URL yet) -- shipping the placeholder into
 * deployed code would silently defeat the whole point of rebuilding.
 * @param rebuiltDeployments - The rebuild's planned deployments
 * @param expectedLocalStaticWebsiteNames - Static website names declared by any config in this deploy run
 */
export function assertEnvResolvedAfterRebuild(
  rebuiltDeployments: ReadonlyArray<PlannedDeployment>,
  expectedLocalStaticWebsiteNames: ReadonlySet<string>,
): void {
  if (!needsEnvRebuild(rebuiltDeployments, expectedLocalStaticWebsiteNames)) return;
  throw CLIError({
    code: "STATIC_WEBSITE_URL_NOT_RESOLVED",
    message:
      "A static website referenced by env still has no URL after rebuilding to pick up " +
      "this deploy's own config changes.",
    suggestion: "Re-run the deploy; the static website's URL may not be assigned yet.",
  });
}

/**
 * Strip the services a migration test deploy must not manage, so plan modules
 * see an application that already reflects the deploy's scope. Baseline deploys
 * omit executors and Auth user profiles (data loading must not trigger current
 * event handlers or reference the final schema); every migration test deploy
 * omits workspace-bound static website custom domains.
 * @param application - Application built from the user's config
 * @param internalContext - Behavior the deploy entry points choose; only the migration test overrides are read here
 * @returns The application as the migration test deploy manages it
 */
export function adjustApplicationForMigrationTest(
  application: ConfigServices,
  internalContext: DeployInternalContext | undefined,
): ConfigServices {
  if (!internalContext?.migrationTestSnapshots) {
    return application;
  }
  const forBaseline = internalContext.migrationTestBaselines !== undefined;
  const authServices = forBaseline
    ? application.authServices.map((authService) => ({ ...authService, userProfile: undefined }))
    : application.authServices;
  return {
    ...application,
    executorService: forBaseline ? undefined : application.executorService,
    authServices,
    staticWebsiteServices: application.staticWebsiteServices.map((website) => ({
      ...website,
      customDomains: undefined,
    })),
  };
}

type WorkspaceSdkVersionNotRecorded = { type: "workspaceSdkVersionNotRecorded"; details: string };

type DeployWarning =
  | ({ type: "onAppLabelsDropped" } & RemainingApplyResult["droppedOnAppLabels"][number])
  | WorkspaceSdkVersionNotRecorded;

/** What an applied deploy reports; `tailor deploy --json` prints it as is. */
interface DeployResult {
  summary: PlanSummary;
  status: "applied";
  workspaceId: string;
  /** Present when the deploy was asked to load the deployed applications. */
  applications?: DeployedApplication[] | undefined;
  tailordbMaintenance?: RemainingApplyResult["maintenance"];
  deployedHooks?: DeployedHookOutput[];
  warnings?: DeployWarning[];
}

/**
 * Record on the workspace the SDK version that applied its resources, keeping its other labels.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @returns The warning to report when the Platform rejected the write or the request failed, which leaves the deploy applied
 */
async function recordWorkspaceSdkVersion(
  client: OperatorClient,
  workspaceId: string,
): Promise<WorkspaceSdkVersionNotRecorded | undefined> {
  try {
    await writeMetadataLabelsDirect(client, {
      trn: workspaceTrn(workspaceId),
      labels: { [sdkVersionLabelKey]: await sdkVersionLabelValue() },
    });
    return undefined;
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    logger.warn(
      labelCountViolation(error) === undefined
        ? `Could not record the SDK version on workspace "${workspaceId}": ${error.message}. The next deploy tries again.`
        : `Workspace "${workspaceId}" has no room for more labels, so the SDK version that deployed it is not recorded on it. Remove labels that tailor does not set from it to make room.`,
    );
    return { type: "workspaceSdkVersionNotRecorded", details: error.message };
  }
}

/**
 * Deploy the configured application to the Tailor platform.
 * @param options - Deploy execution options
 * @param cliContext - Global CLI arguments to preserve in recovery actions
 * @param internalContext - Behavior the entry points choose: loading the deployed applications into the result, skipping hooks, and migration test overrides
 * @returns `{ bundledScripts, httpAdapterScripts }` for a build-only run, undefined for a dry run, otherwise the applied deploy's result
 */
async function deployInternal(
  options?: DeployOptions,
  cliContext?: DeployCLIContext,
  internalContext?: DeployInternalContext,
) {
  return withSpan("deploy", async (rootSpan) => {
    rootSpan.setAttribute("deploy.dry_run", options?.dryRun ?? false);

    // Before the first config load, so this run re-evaluates user modules
    // instead of reusing another run's cached ones, and is judged on the keys
    // it declares rather than on ones an earlier failed run left behind.
    beginUserModuleRun();
    beginWaitPointScope();

    const configPaths = parseDeployConfigPaths(options?.configPath);
    const dryRun = options?.dryRun ?? false;
    const buildOnly =
      options?.buildOnly ?? parseBoolean(process.env.TAILOR_DEPLOY_BUILD_ONLY) === true;
    const preflightConfigs = buildOnly
      ? []
      : await withSpan("config.preflight", () =>
          loadDeployConfigs({ configPaths, dryRun, buildOnly }),
        );
    const resolvedConfigPaths = preflightConfigs.map((entry) => loadedSettings(entry).path);
    const workspaceContextTargets = preflightConfigs.map((entry) =>
      entry.kind === "config"
        ? {
            configPath: entry.config.path,
            applicationId: entry.config.id ?? `name:${entry.config.name}`,
          }
        : { configPath: entry.workspace.path },
    );
    const workspace = buildOnly
      ? undefined
      : await resolveDeployWorkspace({
          workspaceId: options?.workspaceId,
          profile: options?.profile,
          createWorkspace: options?.createWorkspace,
          workspaceName: options?.workspaceName,
          workspaceRegion: options?.workspaceRegion,
          organizationId: options?.organizationId,
          folderId: options?.folderId,
          dryRun,
          contextTargets: workspaceContextTargets,
          deployArgs: retryDeployArgs(options, resolvedConfigPaths, cliContext),
          workspaceCommandArgs: workspaceRecoveryArgs(options, cliContext),
          workspaceCommandJson: cliContext?.json || logger.jsonMode,
        });
    const expectedLocalStaticWebsiteNames =
      collectExpectedLocalStaticWebsiteNamesFromConfigs(preflightConfigs);

    // Cleaned once, before the first build, so a later conditional rebuild
    // (see the `needsUrlResolution` branch below) finds the cache the first
    // build just populated instead of wiping it and re-bundling everything
    // from scratch a second time.
    const noCache = options?.noCache ?? false;
    const cacheDir = path.resolve(getDistDir(), "cache");
    if (options?.cleanCache) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      logger.info("Bundle cache cleaned");
    }

    const build = (previousTargets?: ReadonlyArray<BuiltDeploymentTarget>) =>
      withSpan("build", () =>
        buildDeploymentTargets({
          configPaths,
          loadedConfigs: buildOnly ? undefined : preflightConfigs,
          dryRun,
          buildOnly,
          noCache,
          cacheDir,
          client: workspace?.client,
          workspaceId: workspace?.workspaceId,
          expectedLocalStaticWebsiteNames,
          previousTargets,
        }),
      );

    const targets = await build();
    if (buildOnly) {
      return {
        bundledScripts: mergeBundledScripts(targets),
        httpAdapterScripts: collectHttpAdapterScripts(targets),
      };
    }

    assertUniqueGlobalResourceNames(targets);

    // Note: the normal apply path intentionally skips writing bundle files to
    // .tailor/. Bundles are kept in memory and uploaded directly to the
    // function registry. To test a function locally, use `function run`
    // with a .ts source file instead of a pre-bundled .js file.

    if (!workspace) throw internalError("Workspace was not resolved");
    const { client, workspaceId } = workspace;

    rootSpan.setAttribute(
      "app.name",
      targets.flatMap((target) => target.applications.map(({ name }) => name)).join(","),
    );
    rootSpan.setAttribute("workspace.id", workspaceId);

    // Reused on a rebuild's replan (see below) instead of re-scanning
    // metadata: applyPrerequisiteResources only touches
    // secretManager/staticWebsite/aiGateway/idp/auth labels, and none of the
    // 5 resource kinds a rebuild actually re-diffs (functionRegistry,
    // pipeline, application, executor, workflow) read metadata for those
    // kinds, so the first pass's batch cannot be stale for them.
    let firstMetadataClient: OperatorClient | undefined;
    type PlanReuse = {
      skip: ReadonlySet<ReusablePlanKind>;
      previousDeployments: ReadonlyArray<PlannedDeployment>;
    };
    const plan = async (targets: ReadonlyArray<BuiltDeploymentTarget>, reuse?: PlanReuse) => {
      const planTargets = targets.map((target) => ({
        ...target,
        application: adjustApplicationForMigrationTest(target.application, internalContext),
      }));
      const metadataClient =
        reuse && firstMetadataClient
          ? firstMetadataClient
          : await withSpan("plan.metadataLookup", () =>
              createMetadataLookupClient({
                client,
                workspaceId,
                owners: planTargets.map(({ owner }) => owner),
              }),
            );
      firstMetadataClient = metadataClient;
      const runInputs = collectDeployRunPlanInputs(planTargets, !options?.dryRun);
      const deployments = await planDeploymentTargets({
        targets: planTargets,
        runInputs,
        client: metadataClient,
        workspaceId,
        noSchemaCheck: options?.noSchemaCheck,
        migrationSkipSteps: options?.migrationSkipSteps,
        migrationRecoveryProfile: options?.profile,
        migrationTestBaselines: internalContext?.migrationTestBaselines,
        migrationTestSnapshots: internalContext?.migrationTestSnapshots,
        migrationMachineUserOverride: internalContext?.migrationMachineUserOverride,
        skip: reuse?.skip,
        previousDeployments: reuse?.previousDeployments,
      });
      dropCrossDeploymentManagedDeletes(deployments);
      scheduleRenamedAppDeletes(deployments);
      for (const deployment of deployments) {
        assertResourcesFromOwnConfig(deployment.source, {
          applications: deployment.applications,
          takeovers: collectTakeovers(deploymentPlanResults(deployment)),
          applicationDeletes: deployment.app.deletes,
        });
      }
      await assertResourcesNotInUse({ deployments, command: "deploy", client, workspaceId });
      assertNoSingleRunTransferHandoff(deployments);
      return { planTargets, metadataClient, runInputs, deployments };
    };

    const { planTargets, metadataClient, runInputs, deployments } = await plan(targets);
    assertSkipNamespacesKnown(
      options?.migrationSkipSteps ?? new Map(),
      new Set(
        deployments.flatMap((deployment) =>
          deployment.tailorDB.context.tailorDBInputs.map((input) => input.namespace),
        ),
      ),
    );

    const missingDependentApps = (
      await Promise.all(
        planTargets.map((target) =>
          target.source.kind === "config"
            ? fetchMissingDependentApps({
                client: metadataClient,
                workspaceId,
                application: { ...target.source.application, ...target.application },
                runAppIds: runInputs.runAppIds ?? new Set<string>(),
                subscribedKeys: subscribedResourceKeys(runInputs.eventSubscriptions, target),
                jobsByWorkflow: target.workflowBuildResult?.mainJobDeps ?? {},
              })
            : Promise.resolve([]),
        ),
      )
    ).flat();

    // `env`'s static website placeholders are resolved once, at build time,
    // before this deploy has applied anything. When one references a site the
    // prerequisite apply below just creates, the placeholder is still
    // literally present in `application.env` -- rebuilding now re-resolves it
    // and rebundles only workflow jobs and auth hooks, the two kinds that
    // embed `env` directly (resolver/executor read it through a separate,
    // always-freshly-generated expression, not their function bundle, so they
    // don't need rebundling; see `loadApplication`'s `previous` handling).
    // TailorDB migration scripts don't need this either: they re-resolve
    // `env` themselves right before executing.
    const needsUrlResolution = needsEnvRebuild(deployments, expectedLocalStaticWebsiteNames);

    const hooks = internalContext?.skipDeployedHooks ? [] : collectDeployedHooks(targets);
    const pendingDeployedHooks = hooks.map(({ ref }) => ref);
    const reviewOptions = { yes: options?.yes ?? false, noValidate: options?.noValidate };
    let planSummary = await reviewDeploymentPlans({
      ...reviewOptions,
      deployments,
      dryRun,
      missingDependentApps,
      pendingDeployedHooks,
    });

    if (dryRun) {
      for (const { application, pluginId } of pendingDeployedHooks) {
        logger.info(
          `Hook to run after apply: "${pluginId}"${application === undefined ? "" : ` (app "${application}")`}`,
        );
      }
      logger.info("Dry run enabled. No changes applied.");
      return undefined;
    }

    // Validate TailorDB's migration state before anything is applied, so a
    // stale migration checkpoint or schema fails the deploy with nothing yet
    // mutated -- not after the prerequisite resources below are already
    // created or updated.
    await preflightAllTailorDB(client, deployments);

    // secretManager/staticWebsite/aiGateway/idp/auth's prerequisite resources
    // can never reference a static website's URL, so applying them first is
    // safe -- and it means a site this same deploy creates already exists by
    // the time env is read again below.
    const prerequisites = await applyPrerequisiteResources(client, deployments);

    let applied: RemainingApplyResult;
    if (needsUrlResolution) {
      logger.info(
        "A static website was just created; rebuilding so env resolves to its real URL before the rest of this deploy applies.",
      );
      // Reuses everything from the first build except `env` resolution and
      // the workflow-job/auth-hook bundles it feeds -- see `loadApplication`'s
      // `previous` handling for what that skips.
      const rebuiltTargets = await build(targets);
      assertUniqueGlobalResourceNames(rebuiltTargets);
      // None of REUSABLE_ON_REBUILD_KINDS's plans can change from this
      // rebuild (see its definition), and each was already confirmed once
      // above -- reuse them instead of re-querying the platform and
      // re-diffing them for a second time in the same deploy.
      const rebuilt = await plan(rebuiltTargets, {
        skip: REUSABLE_ON_REBUILD_KINDS,
        previousDeployments: deployments,
      });
      assertEnvResolvedAfterRebuild(rebuilt.deployments, expectedLocalStaticWebsiteNames);
      planSummary = await reviewDeploymentPlans({
        ...reviewOptions,
        deployments: rebuilt.deployments,
        confirmedDeployments: deployments,
      });
      applied = await applyRemainingResources(client, rebuilt.deployments);
    } else {
      applied = await applyRemainingResources(client, deployments);
    }
    const workspaceSdkVersionWarning = await recordWorkspaceSdkVersion(client, workspaceId);
    const { maintenance: tailordbMaintenance, labelRejections } = applied;
    const warnings = [
      ...[...prerequisites.droppedOnAppLabels, ...applied.droppedOnAppLabels].map((dropped) => ({
        type: "onAppLabelsDropped" as const,
        ...dropped,
      })),
      ...(workspaceSdkVersionWarning ? [workspaceSdkVersionWarning] : []),
    ];

    const loadApplications = internalContext?.loadApplications && labelRejections.length === 0;
    const deployed =
      pendingDeployedHooks.length > 0 || loadApplications
        ? await loadDeployedTargets({ client, workspaceId, targets }).catch((error: unknown) => {
            if (pendingDeployedHooks.length)
              throw deployedHookLoadFailure(error, pendingDeployedHooks.map(deployedHookLabel));
            throw CLIError({
              code: "DEPLOY_RESULT_LOAD_FAILED",
              message:
                "Platform resources were applied successfully, but loading the deployed application information failed.",
              details: error instanceof Error ? error.message : String(error),
              suggestion:
                "Fix the error and run tailor deploy again. Unchanged resources are not re-applied.",
              cause: error,
            });
          })
        : undefined;
    const deployedHooks = deployed
      ? await runDeployedHooks({
          client,
          workspaceId,
          hooks,
          deployed,
          profile: options?.profile,
        })
      : [];
    if (labelRejections.length > 0) throw applicationLabelLimitError(labelRejections);

    const reclaimedRuns = (
      await reclaimFinishedWorkflowRuns({
        client,
        workspaceId,
        profile: options?.profile,
        now: new Date(),
      })
    )?.removed.length;
    if (reclaimedRuns) {
      logger.info(`Removed the resources of ${reclaimedRuns} finished \`workflow run\` run(s).`);
    }

    const result: DeployResult = {
      summary: planSummary,
      status: "applied",
      workspaceId,
      applications: loadApplications ? deployed?.flatMap((entry) => entry.applications) : undefined,
      ...(tailordbMaintenance.length ? { tailordbMaintenance } : {}),
      ...(deployedHooks.length ? { deployedHooks } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
    return result;
  });
}

/**
 * Print an applied deploy's result: as JSON in JSON mode, otherwise as a success line.
 * @param result - Result of the applied deploy
 */
export function printDeployResult(result: DeployResult): void {
  if (logger.jsonMode) logger.out(result);
  else logger.success("Successfully applied changes.");
}

/**
 * Deploy using the programmatic CLI API.
 * @param options - Deploy execution options
 * @returns `{ bundledScripts, httpAdapterScripts }` for a build-only run (`buildOnly`, or `TAILOR_DEPLOY_BUILD_ONLY=true`), otherwise undefined
 */
export async function deploy(options?: DeployOptions) {
  const result = await deployInternal(options, undefined, { loadApplications: logger.jsonMode });
  if (result !== undefined && "status" in result) {
    printDeployResult(result);
    return undefined;
  }
  return result;
}

/**
 * Deploy TailorDB baseline snapshots for an isolated migration test.
 * @param options - Deploy execution options
 * @param baselines - Baseline snapshots keyed by TailorDB namespace
 * @param baselineSnapshots - All schema snapshots that must match the source before data loading
 * @returns Deploy result
 */
export function deployMigrationTestBaseline(
  options: DeployOptions,
  baselines: ReadonlyMap<string, TailorDBMigrationTestBaseline>,
  baselineSnapshots: TailorDBMigrationTestSnapshots,
) {
  return deployInternal(options, undefined, {
    migrationTestBaselines: baselines,
    migrationTestSnapshots: baselineSnapshots,
    skipDeployedHooks: true,
  });
}

/**
 * Deploy pending migrations without emitting deploy's standalone result payload.
 * @param options - Deploy execution options
 * @param snapshots - Final committed snapshots keyed by TailorDB namespace
 * @param machineUser - Machine user that runs the migration scripts in place of the configured one
 * @returns Deploy result
 */
export function deployMigrationTestTarget(
  options: DeployOptions,
  snapshots: TailorDBMigrationTestSnapshots,
  machineUser?: string,
) {
  return deployInternal(options, undefined, {
    migrationTestSnapshots: snapshots,
    migrationMachineUserOverride: machineUser,
    skipDeployedHooks: true,
  });
}

/**
 * Deploy from the command adapter while preserving global CLI arguments in recovery actions.
 * @param options - Deploy execution options
 * @param cliContext - Global CLI arguments already applied by the command runner
 * @returns The applied deploy's result, which the command prints with {@link printDeployResult}; `{ bundledScripts, httpAdapterScripts }` for a build-only run; undefined for a dry run
 */
export function deployFromCLI(options: DeployOptions | undefined, cliContext: DeployCLIContext) {
  return deployInternal(options, cliContext, { loadApplications: logger.jsonMode });
}
