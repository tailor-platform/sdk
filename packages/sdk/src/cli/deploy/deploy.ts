import * as fs from "node:fs";
import * as path from "pathe";
import { recoveryContextArgs } from "#/cli/args/args";
import { readBooleanEnv } from "#/cli/args/env-vars";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { ownedNamespaces } from "#/cli/config/config-file";
import { type LoadedConfigFile, tailorDBTypeNameGroupsOf } from "#/cli/config/config-loader";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, internalError } from "#/cli/errors/errors";
import {
  type CLIWarning,
  collectWarnings,
  recordWarning,
  reportWarning,
} from "#/cli/errors/warnings";
import { getOrNull, isRequestFailure, type OperatorClient } from "#/cli/platform/client";
import { withWorkspaceSelection } from "#/cli/platform/context";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { type ConfigServices } from "#/cli/services/application";
import { parseStaticWebsiteUrlPlaceholder } from "#/cli/services/static-website-urls";
import {
  assertUniqueTailorDBTypeNamesWithExternal,
  type AssertUniqueTailorDBTypeNamesWithExternalArgs,
} from "#/cli/services/tailordb/type-name-validation";
import { withSpan } from "#/cli/telemetry/index";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import { reclaimFinishedWorkflowRuns } from "#/cli/workflow/workflow-run";
import { listEnvOverrides } from "#/parser/app-config/config-export";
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
  REUSABLE_PLAN_KINDS,
  type ReusablePlanKind,
} from "./apply-phases";
import { planAuth } from "./auth";
import { collectHttpAdapterScripts, mergeBundledScripts } from "./bundled-scripts";
import { type PlanSummary } from "./change-set";
import { assertNoSingleRunTransferHandoff } from "./custom-domain-transfer-guard";
import { assertResourcesFromOwnConfig } from "./define-app-guard";
import { fetchMissingDependentApps } from "./dependency-records";
import { warnHeldDeployLock, withWorkspaceDeployLock } from "./deploy-lock";
import {
  collectDeployedHooks,
  deployedHookLabel,
  deployedHookLoadFailure,
  type DeployedHookOutput,
  loadDeployedTargets,
  runDeployedHooks,
} from "./deployed-hooks";
import {
  beginConfigEvaluation,
  buildDeploymentTargets,
  loadDeployConfigs,
  loadedSettings,
  parseDeployConfigPaths,
  sourceApplicationName,
  sourcePath,
  type BuiltDeploymentTarget,
  type EvaluateDeployConfigs,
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
  type ResourceKind,
  MAKE_ROOM_FOR_LABELS,
  resourceTrn,
  sdkNameLabelKey,
  sdkVersionLabelKey,
  sdkVersionLabelValue,
  writeMetadataLabelsDirect,
} from "./label";
import {
  assertUniqueGlobalResourceNames,
  collectTakeovers,
  dropCrossDeploymentManagedDeletes,
  type GloballyNamedResourceType,
  MANAGED_RESOURCES,
  scheduleRenamedAppDeletes,
} from "./managed-resources";
import { createMetadataLookupClient } from "./metadata-lookup";
import {
  type CollectPendingConfirmationsParams,
  collectPendingConfirmations,
} from "./pending-confirmations";
import { buildDeploymentPlans, type DeployPlan, type DeploymentPlanOptions } from "./plan-report";
import { reportDeployProgress, withDeployProgress } from "./progress";
import { keepProtectedResourcesOf } from "./protected-resources";
import { fetchProtectedResources, type ProtectedResources } from "./protection-label";
import { planPipeline } from "./resolver";
import { assertResourcesNotInUse } from "./resources-in-use";
import { type ConfirmDeployPlan, confirmationReview, type ReviewDeployPlan } from "./review";
import { planSecretManager } from "./secret-manager";
import { deploySignal, deployStep, withDeploySignal } from "./signal";
import { planStaticWebsite } from "./staticwebsite";
import { planTailorDB } from "./tailordb";
import { planTailorDBReplication } from "./tailordb-replication";
import { assertSkipNamespacesKnown } from "./tailordb/migration-skip-steps";
import { validatePlans } from "./validate-plan";
import {
  collectVisibleIdpNames,
  collectVisibleResolverNamespaces,
  collectVisibleTailorDBTypeNamespaces,
} from "./visible-resources";
import { countOpenExecutions, planWorkflow } from "./workflow";
import { planWorkflowJobFunctionExecutionPolicy } from "./workflow-execution-policy";
import {
  type DeployWorkspacePrompts,
  resolveDeployWorkspace,
  type ResolvedDeployWorkspace,
} from "./workspace";
import type { BundledScripts } from "#/cli/services/function-registry-types";
import type { HttpAdapterBundleResult } from "#/cli/services/http-adapter/bundler";
import type { DeployedApplication } from "#/plugin/types";
import type { AppIdMoveConfirmation } from "./app-id-lock";
import type { DeployProgressEvent } from "./progress-events";
import type { MigrationTestPlanInputs, PlanContext, TailorDBPlanInputs } from "./types";
import type { Span } from "@opentelemetry/api";

export interface DeployOptions {
  /** A config that reads `TAILOR_PLATFORM_WORKSPACE_ID` does not see this: set the variable too. */
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /**
   * The config to deploy, or several to deploy together. A string that lists several, separated
   * by commas, is deprecated: pass them as an array.
   */
  configPath?: string | readonly string[] | undefined;
  dryRun?: boolean | undefined;
  /**
   * Decides whether to apply a plan that needs confirmation (deleting, replacing, or taking over
   * resources, and the other entries of `plan.confirmations`). Called before anything is applied,
   * and again when a rebuild for static website URLs adds confirmations; return false to cancel
   * the deploy with `DEPLOY_CANCELLED`. Not called for a dry run or a plan with nothing to
   * confirm. Without it, a plan that needs confirmation stops the deploy with
   * `DEPLOY_CONFIRMATION_REQUIRED`.
   */
  confirm?: ConfirmDeployPlan | undefined;
  /**
   * Decides whether a config that `.github/tailor.lock` has no app id for is the config of the
   * lock's one entry whose file no longer exists, moved; return true to keep that entry's app id.
   * Called only when the deploy would record an id for the config. Without it, such a config stops
   * the deploy with `APP_ID_NOT_RECORDED`.
   *
   * **Beta:** This API may change in future releases.
   */
  confirmAppIdMove?: AppIdMoveConfirmation | undefined;
  /**
   * `yes: true` cannot be combined with `confirm`.
   * @deprecated since 2.57.0 — use `confirm: () => true` instead. codemod: v3/cli-option-names
   */
  yes?: boolean | undefined;
  /**
   * Check the remote TailorDB schema against the migration history before deploying (default
   * true).
   *
   * **Beta:** This API may change in future releases.
   */
  schemaCheck?: boolean | undefined;
  /**
   * Steps of an in-progress multi-step migration to skip, keyed by namespace.
   *
   * **Beta:** This API may change in future releases.
   */
  migrationSkipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Validate the planned requests before applying them (default true). */
  validate?: boolean | undefined;
  /**
   * @deprecated since 2.57.0 — use `validate: false` in place of `noValidate: true`. codemod: v3/cli-option-names
   */
  noValidate?: boolean | undefined;
  /** Reuse cached function bundles (default true). */
  cache?: boolean | undefined;
  /**
   * @deprecated since 2.57.0 — use `cache: false` in place of `noCache: true`. codemod: v3/cli-option-names
   */
  noCache?: boolean | undefined;
  /** Remove the bundle cache before building. */
  cleanCache?: boolean | undefined;
  /**
   * How long to wait, in milliseconds, while another run holds the workspace's deploy lock, or while
   * a TailorDB migration run that this deploy does not go on with is active (default 0). The deploy
   * then fails with `DEPLOY_LOCK_HELD` or `MIGRATION_EXECUTION_ACTIVE` before it builds.
   */
  lockWaitTimeout?: number | undefined;
  createWorkspace?: boolean | undefined;
  workspaceName?: string | undefined;
  workspaceRegion?: string | undefined;
  organizationId?: string | undefined;
  folderId?: string | undefined;
  // NOTE(remiposo): This could potentially be exposed as a CLI option.
  buildOnly?: boolean | undefined;
  /**
   * Called with each step the deploy reports while it runs; see {@link DeployProgressEvent}. A
   * promise it returns is not awaited. An error it throws, or a rejection of that promise, is logged
   * as a warning, once per call, and does not change what the deploy does or returns.
   */
  onProgress?: ((event: DeployProgressEvent) => void) | undefined;
  /**
   * Stops the deploy at its next step, rejecting with the signal's reason: before it applies the
   * plan, before it applies the rest of the plan after a rebuild for static website URLs (what it
   * applied first, such as static websites, stays), before it updates the first function when a
   * TailorDB migration is pending, each pending migration, the start or resume of a migration's
   * run, and each `onDeployed` hook. A read in flight before the deploy sends its first change
   * stops at once, and so does a wait: for the workspace's deploy lock,
   * for the CLI's config file, and for a TailorDB migration run. That run goes on, and the next
   * deploy stops until it is settled, or, for a `migrate.ts` that exports two or more `steps`, waits
   * for it and finishes the migration if it succeeds. Any other request in flight and a running hook finish
   * first, apart from the static website uploads of a hook's `publish()`, which stop at once and
   * make `publish()` reject with the reason; the deploy then stops when the hook lets that
   * rejection through. An abort after the last step, such as during the last `onDeployed` hook,
   * lets the deploy return its result, without `reclaimedWorkflowRuns`. When the step it stopped at
   * ends with another error, such as the one for that migration run, the reason's `--json` form
   * (see `errorToJson`) lists that error under `context.warnings` as `deployAborted` when the
   * reason is an `Error`; it is printed either way. `onProgress` gets `abortReceived` when the
   * signal aborts while the deploy runs.
   */
  signal?: AbortSignal | undefined;
}

/** What a deploy run reads from its options once the deprecated names are mapped to theirs. */
export type DeployRunOptions = Omit<
  DeployOptions,
  "confirm" | "confirmAppIdMove" | "yes" | "noValidate" | "noCache" | "onProgress"
>;

/** What only an adapter gives a deploy: how it reviews the plan, asks, and reports progress. */
export interface DeployAdapter {
  review: ReviewDeployPlan;
  /** Questions to ask while resolving the workspace; without them it is not asked. */
  workspacePrompts?: DeployWorkspacePrompts | undefined;
  /** Whether an app directory moved, keeping its app id; without it the deploy stops. */
  confirmAppIdMove?: AppIdMoveConfirmation | undefined;
  /** The `tailor deploy` command line of this run, for errors a rerun with other options fixes. */
  rerunArgs?: ((configPaths: readonly string[]) => readonly string[]) | undefined;
  /** Arguments that make a suggested `tailor workspace` command select this run's profile. */
  workspaceCommandArgs?: readonly string[] | undefined;
  /** Whether a suggested `tailor workspace` command adds `--json`. */
  workspaceCommandJson?: boolean | undefined;
  /** Whether each command an `onDeployed` hook runs gets a process group of its own. */
  ownCommandGroups?: boolean | undefined;
  onProgress?: ((event: DeployProgressEvent) => void) | undefined;
  evaluateConfigs?: EvaluateDeployConfigs | undefined;
  /** Receives the resolved workspace, and returns whether to load the configs again for it. */
  onWorkspaceResolved?: ((workspaceId: string) => boolean) | undefined;
}

interface DeployInternalContext {
  migrationTest?: MigrationTestPlanInputs | undefined;
  loadApplications?: boolean | undefined;
  skipDeployedHooks?: boolean | undefined;
}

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

/**
 * The TRN kind, in lookup order, under which `shouldForceApplyAll` looks up each type's
 * `globalNames`, or `false` for a type it does not look up by them.
 */
const FORCE_APPLY_SERVICE_KINDS = {
  staticwebsite: "staticwebsite",
  aigateway: "aigateway",
  "tailordb.replication_destination": "tailordb_replication_destination",
  "tailordb.replication": "tailordb_replication",
  "pipeline.service": "pipeline",
  "idp.service": "idp",
  "auth.service": "auth",
  executor: "executor",
  workflow: "workflow",
  "tailordb.service": "tailordb",
  "secret.vault": "vault",
  application: false,
  "auth.connection": false,
  workflow_job_function: false,
  workflow_job_function_execution_policy: false,
} as const satisfies Record<GloballyNamedResourceType, ResourceKind | false>;

/**
 * Detect whether any resource owned by this config was last applied by a
 * different SDK version, in which case every resource is re-applied.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param owner - Owner of the resources the deploy manages
 * @param target - The config's built deployment target
 * @param functionEntries - Function registry entries of the config
 * @returns True when an owned resource carries a different sdk-version label
 */
export async function shouldForceApplyAll(
  client: OperatorClient,
  workspaceId: string,
  owner: DeployOwner,
  target: BuiltDeploymentTarget,
  functionEntries: ReadonlyArray<{ name: string }>,
) {
  const managedByOwner = (labels: Record<string, string>) =>
    owner.kind === "workspace" ? isOwnedBy(labels, owner) : labels[sdkNameLabelKey] === owner.name;
  const candidateTrns = new Set<string>();

  for (const app of target.applications) {
    if (app.subgraphs.length > 0) {
      candidateTrns.add(resourceTrn(workspaceId, "application", app.name));
    }
  }
  for (const [type, kind] of Object.entries(FORCE_APPLY_SERVICE_KINDS) as Array<
    [GloballyNamedResourceType, ResourceKind | false]
  >) {
    if (kind === false) continue;
    for (const name of MANAGED_RESOURCES[type].globalNames(target)) {
      candidateTrns.add(resourceTrn(workspaceId, kind, name));
    }
  }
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
  tailorDBPlanInputs: TailorDBPlanInputs;
  /** Resource kinds to reuse from the previous plan instead of re-planning. */
  skip?: ReadonlySet<ReusablePlanKind> | undefined;
  /** This target's own plan result from before the rebuild, source for `skip` reuse. */
  previous?: PlannedDeployment | undefined;
};

type ReviewDeploymentPlansParams = CollectPendingConfirmationsParams &
  Pick<DeploymentPlanOptions, "pendingDeployedHooks"> & {
    review: ReviewDeployPlan;
    validate: boolean;
    dryRun?: boolean | undefined;
  };

type PlanDeploymentTargetsParams = Omit<PlanDeploymentTargetParams, "target" | "previous"> & {
  planTarget?: ((params: PlanDeploymentTargetParams) => Promise<PlannedDeployment>) | undefined;
  /** Prior plan results, matched to targets by config path, source for `skip` reuse. */
  previousDeployments?: ReadonlyArray<PlannedDeployment> | undefined;
};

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
    idpConfigNames.set(authService.config.name, authService.config.idProvider?.name);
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
  expectedLocalStaticWebsiteNames: ReadonlySet<string>,
): DeployRunPlanInputs {
  const eventSubscriptions = collectEventSubscriptions(targets);
  assertRecordableDependencies(eventSubscriptions, writes);
  return {
    eventSubscriptions,
    runAppIds: new Set(
      targets.map((target) => applicationIdOf(target.owner)).filter((id) => id !== undefined),
    ),
    expectedLocalStaticWebsiteNames,
    externalAuthIdpConfigNames: collectExternalAuthIdpConfigNames(targets),
    plannedMachineUsers: collectPlannedMachineUsers(targets),
  };
}

async function planDeploymentTarget(
  params: PlanDeploymentTargetParams,
): Promise<PlannedDeployment> {
  const { target, targets, runInputs, client, workspaceId, tailorDBPlanInputs, skip, previous } =
    params;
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
    const snapshot = tailorDBPlanInputs.migrationTestSnapshots?.get(service.namespace);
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
      ...tailorDBPlanInputs,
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
      kept: previous?.kept ?? [],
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

/**
 * Validate the plan, then hand it to the review, so each confirmation is answered with the whole
 * plan in view.
 * @param params - Deployments to review, and how to review them
 * @returns The reviewed plan
 */
async function reviewDeploymentPlans(params: ReviewDeploymentPlansParams): Promise<DeployPlan> {
  const { deployments, review, validate, dryRun = false, pendingDeployedHooks } = params;
  if (validate) {
    await validatePlans(
      deployments.map((deployment) => ({
        application: sourceApplicationName(deployment.source),
        results: deploymentPlanResults(deployment),
      })),
    );
  }
  const confirmations = collectPendingConfirmations(params);
  const plans = buildDeploymentPlans(confirmations, { dryRun, pendingDeployedHooks });
  await withSpan("confirm", () => review({ confirmations, plans, validationSkipped: !validate }));
  return plans.plan;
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
      Object.values(env).some((value) => {
        const siteName = parseStaticWebsiteUrlPlaceholder(value)?.siteName;
        return siteName !== undefined && expectedLocalStaticWebsiteNames.has(siteName);
      }),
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
 * @param migrationTest - What `tailordb migration test` gives the deploy, absent for other deploys
 * @returns The application as the migration test deploy manages it
 */
export function adjustApplicationForMigrationTest(
  application: ConfigServices,
  migrationTest: MigrationTestPlanInputs | undefined,
): ConfigServices {
  if (!migrationTest?.migrationTestSnapshots) {
    return application;
  }
  const forBaseline = migrationTest.migrationTestBaselines !== undefined;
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

/** A warning about a TailorDB migration's run, raised with the plan or by the run itself. */
type MigrationNoticeWarning = CLIWarning<"migrationNotice">;

/** Type definitions the deploy could not generate for a config; the deploy goes on without them. */
type TypeDefinitionsFailedWarning = CLIWarning<"typeDefinitionsFailed">;
type DeployAbortedWarning = CLIWarning<"deployAborted">;

/** An app id the deploy wrote to `.github/tailor.lock` or a config, as `onProgress` reported it. */
type AppIdChange = Extract<
  DeployProgressEvent,
  { type: "appIdRecorded" | "appIdInjected" | "appIdMovedToLock" }
>;

interface RunReports {
  appIdChanges: AppIdChange[];
}

/** A warning a deploy reports besides the plan's, in the order the deploy reported them. */
export type DeployRunWarning = CLIWarning;

/** What an applied deploy reports; `tailor deploy --json` prints it as is. */
export interface AppliedDeployResult {
  /** Counts of the changes the deploy applied. */
  summary: PlanSummary;
  status: "applied";
  /** The workspace the deploy applied the resources to. */
  workspaceId: string;
  /** The changes the deploy applied. */
  changes: DeployPlan["changes"];
  /** The deployed applications, in config order; `deploy()` always includes them. */
  applications?: DeployedApplication[] | undefined;
  /** How long TailorDB migrations kept tables in maintenance mode; left out when none did. */
  tailordbMaintenance?: RemainingApplyResult["maintenance"];
  /** What plugins' `onDeployed` hooks returned as `outputs`; left out when none did. */
  deployedHooks?: DeployedHookOutput[];
  /**
   * The plan's warnings, then the other warnings in the order the deploy reported them; left out
   * when there are none.
   */
  warnings?: Array<DeployPlan["warnings"][number] | DeployRunWarning>;
  /** Custom domains that produced no change, with the reason; left out when there are none. */
  notes?: DeployPlan["notes"];
  /** Protected resources the deploy left in place; left out when there are none. */
  kept?: DeployPlan["kept"];
  /** The app ids the deploy generated, kept, or moved, in the order it wrote them; left out when none. */
  appIdChanges?: AppIdChange[];
  /** True when the deploy created its workspace; left out otherwise. */
  workspaceCreated?: true | undefined;
  /** How many finished `workflow run` runs had their resources removed; left out when none. */
  reclaimedWorkflowRuns?: number | undefined;
}

/** What a dry run reports without applying anything; `tailor deploy --dry-run --json` prints it as is. */
export interface DryRunDeployResult extends Omit<DeployPlan, "warnings"> {
  status: "dryRun";
  /** The plan's warnings, then the other warnings in the order the deploy reported them. */
  warnings: Array<DeployPlan["warnings"][number] | DeployRunWarning>;
}

/** The function bundles of a build-only deploy, which neither logs in nor applies anything. */
export interface BuildOnlyDeployResult {
  status: "buildOnly";
  bundledScripts: BundledScripts;
  /** HTTP adapter bundles keyed by application name. */
  httpAdapterScripts: Map<string, HttpAdapterBundleResult>;
  /** The warnings in the order the deploy reported them; left out when there are none. */
  warnings?: DeployRunWarning[];
}

/** What a deploy returns; `status` tells the three kinds apart. */
export type DeployResult = AppliedDeployResult | DryRunDeployResult | BuildOnlyDeployResult;

/**
 * Record on the workspace the SDK version that applied its resources, keeping its other labels.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 */
async function recordWorkspaceSdkVersion(
  client: OperatorClient,
  workspaceId: string,
): Promise<void> {
  try {
    await writeMetadataLabelsDirect(client, {
      trn: workspaceTrn(workspaceId),
      labels: { [sdkVersionLabelKey]: await sdkVersionLabelValue() },
    });
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    const { message } = error;
    reportWarning({
      type: "workspaceSdkVersionNotRecorded",
      ...(labelCountViolation(error) === undefined
        ? {
            message: `Could not record the SDK version on workspace "${workspaceId}", so the next deploy tries again: ${message}`,
          }
        : {
            message: `Workspace "${workspaceId}" has no room for more labels, so the SDK version that deployed it is not recorded on it.`,
            suggestion: MAKE_ROOM_FOR_LABELS,
          }),
      context: { workspaceId, error: message },
      // oxlint-disable-next-line typescript/no-deprecated -- the deprecated field stays filled until v3
      details: message,
    });
  }
}

/**
 * Deploy the configured application to the Tailor platform.
 * @param deps - Platform access
 * @param options - Deploy execution options
 * @param adapter - How the entry point reviews the plan, asks, and reports progress
 * @param internalContext - Behavior the entry points choose: loading the deployed applications into the result, skipping hooks, and migration test overrides
 * @returns The deploy's result
 */
export async function runDeploy(
  deps: CliDeps,
  options: DeployRunOptions,
  adapter: DeployAdapter,
  internalContext?: DeployInternalContext,
): Promise<DeployResult> {
  const reports: RunReports = { appIdChanges: [] };
  const onProgress = guardProgressListener(adapter.onProgress);
  const listener = (event: DeployProgressEvent) => {
    if (event.type === "migrationNotice" && event.level === "warn") {
      const { namespace, migrationNumber, message, suggestion } = event;
      recordWarning({
        type: "migrationNotice",
        message,
        ...(suggestion ? { suggestion } : {}),
        context: { namespace, migrationNumber },
      } satisfies MigrationNoticeWarning);
    }
    if (
      event.type === "appIdRecorded" ||
      event.type === "appIdInjected" ||
      event.type === "appIdMovedToLock"
    ) {
      reports.appIdChanges.push(event);
    }
    if (
      event.type === "typeDefinitionsGenerated" &&
      !event.result.written &&
      event.result.reason === "failed"
    ) {
      const { configPath, result } = event;
      recordWarning({
        type: "typeDefinitionsFailed",
        message: `Could not generate the type definitions of ${configPath}: ${result.error.message}`,
        context: { configPath, error: result.error },
      } satisfies TypeDefinitionsFailedWarning);
    }
    onProgress(event);
  };
  const { signal } = options;
  const reportAbort = () => {
    listener({ type: "abortReceived" });
  };
  signal?.addEventListener("abort", reportAbort);
  const { value: result, warnings } = await collectWarnings(async () => {
    try {
      return await withDeploySignal(signal, () =>
        withDeployProgress(listener, () =>
          deployInternal(deps, options, adapter, internalContext, reports),
        ),
      );
    } catch (error) {
      if (!signal?.aborted || error === signal.reason) throw error;
      const { error: stopped } = errorToJson(error);
      const { message, suggestion } = stopped;
      reportWarning({
        type: "deployAborted",
        message: typeof message === "string" ? message : String(error),
        ...(typeof suggestion === "string" ? { suggestion } : {}),
        context: { error: stopped },
      } satisfies DeployAbortedWarning);
      throw signal.reason;
    } finally {
      signal?.removeEventListener("abort", reportAbort);
    }
  });
  return withRunWarnings(result, warnings);
}

function withRunWarnings(result: DeployResult, warnings: DeployRunWarning[]): DeployResult {
  if (warnings.length === 0) return result;
  switch (result.status) {
    case "dryRun":
      return { ...result, warnings: [...result.warnings, ...warnings] };
    case "applied":
      return { ...result, warnings: [...(result.warnings ?? []), ...warnings] };
    case "buildOnly":
      return { ...result, warnings };
  }
}

async function deployInternal(
  deps: CliDeps,
  options: DeployRunOptions,
  adapter: DeployAdapter,
  internalContext: DeployInternalContext | undefined,
  reports: RunReports,
): Promise<DeployResult> {
  return withSpan("deploy", async (rootSpan) => {
    rootSpan.setAttribute("deploy.dry_run", options.dryRun ?? false);

    deploySignal()?.throwIfAborted();
    // Before the first config load, so this run re-evaluates user modules
    // instead of reusing another run's cached ones, and is judged on the keys
    // it declares rather than on ones an earlier failed run left behind.
    beginConfigEvaluation();

    const configPaths = parseDeployConfigPaths(options.configPath);
    const dryRun = options.dryRun ?? false;
    const buildOnly = options.buildOnly ?? readBooleanEnv("TAILOR_DEPLOY_BUILD_ONLY");
    const loadConfigs = (appIdsFrom?: readonly LoadedConfigFile[]) =>
      withSpan("config.preflight", () =>
        loadDeployConfigs({
          configPaths,
          dryRun,
          buildOnly,
          confirmAppIdMove: adapter.confirmAppIdMove,
          evaluateConfigs: adapter.evaluateConfigs,
          appIdsFrom,
        }),
      );
    let preflightConfigs = buildOnly ? [] : await loadConfigs();
    const resolvedConfigPaths = preflightConfigs.map((entry) => loadedSettings(entry).path);
    const workspaceContextTargets = preflightConfigs.map((entry) =>
      entry.kind === "config"
        ? {
            configPath: entry.config.path,
            applicationId: entry.config.id ?? `name:${entry.config.name}`,
          }
        : { configPath: entry.workspace.path },
    );
    deploySignal()?.throwIfAborted();
    const workspace = buildOnly
      ? undefined
      : await resolveDeployWorkspace(deps, {
          workspaceId: options.workspaceId,
          profile: options.profile,
          createWorkspace: options.createWorkspace,
          workspaceName: options.workspaceName,
          workspaceRegion: options.workspaceRegion,
          organizationId: options.organizationId,
          folderId: options.folderId,
          dryRun,
          keepSavedSelection: internalContext?.migrationTest !== undefined,
          contextTargets: workspaceContextTargets,
          deployArgs: adapter.rerunArgs?.(resolvedConfigPaths),
          workspaceCommandArgs:
            adapter.workspaceCommandArgs ?? recoveryContextArgs({ profile: options.profile }),
          workspaceCommandJson: adapter.workspaceCommandJson,
          prompts: adapter.workspacePrompts,
        });
    if (workspace && adapter.onWorkspaceResolved?.(workspace.workspaceId)) {
      beginConfigEvaluation();
      preflightConfigs = await loadConfigs(preflightConfigs);
    }
    const run: ResolvedDeployRun = {
      options,
      adapter,
      internalContext,
      reports,
      rootSpan,
      configPaths,
      dryRun,
      buildOnly,
      preflightConfigs,
      workspace,
    };
    if (!workspace) return await deployToWorkspace(run);
    const { client, workspaceId } = workspace;
    if (dryRun) {
      await warnHeldDeployLock(client, workspaceId);
      return await deployToWorkspace(run);
    }
    return await withWorkspaceDeployLock(
      {
        deps,
        profile: options.profile,
        client,
        workspaceId,
        operation: "deploy",
        lockWaitTimeoutMs: options.lockWaitTimeout,
        resumedNamespaces: preflightConfigs.flatMap(ownedNamespaces),
        onWaiting: reportDeployProgress,
      },
      (awaitedMigrationRuns) => deployToWorkspace({ ...run, awaitedMigrationRuns }),
    );
  });
}

type ResolvedDeployRun = {
  options: DeployRunOptions;
  adapter: DeployAdapter;
  internalContext: DeployInternalContext | undefined;
  reports: RunReports;
  rootSpan: Span;
  configPaths: ReturnType<typeof parseDeployConfigPaths>;
  dryRun: boolean;
  buildOnly: boolean;
  preflightConfigs: LoadedConfigFile[];
  /** Left out by a build-only run */
  workspace: ResolvedDeployWorkspace | undefined;
  awaitedMigrationRuns?: ReadonlySet<string> | undefined;
};

async function deployToWorkspace(run: ResolvedDeployRun): Promise<DeployResult> {
  const {
    options,
    adapter,
    internalContext,
    reports,
    rootSpan,
    configPaths,
    dryRun,
    buildOnly,
    preflightConfigs,
    workspace,
  } = run;
  const expectedLocalStaticWebsiteNames =
    collectExpectedLocalStaticWebsiteNamesFromConfigs(preflightConfigs);

  // Cleaned once, before the first build, so a later conditional rebuild
  // (see the `needsUrlResolution` branch below) finds the cache the first
  // build just populated instead of wiping it and re-bundling everything
  // from scratch a second time.
  const noCache = options.cache === false;
  const cacheDir = path.resolve(getDistDir(), "cache");
  if (options.cleanCache) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    reportDeployProgress({ type: "cacheCleaned" });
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
      status: "buildOnly",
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
    protection: ProtectedResources;
  };
  const plan = async (targets: ReadonlyArray<BuiltDeploymentTarget>, reuse?: PlanReuse) => {
    const planTargets = targets.map((target) => ({
      ...target,
      application: adjustApplicationForMigrationTest(
        target.application,
        internalContext?.migrationTest,
      ),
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
    const runInputs = collectDeployRunPlanInputs(
      planTargets,
      !options.dryRun,
      expectedLocalStaticWebsiteNames,
    );
    const planned = await planDeploymentTargets({
      targets: planTargets,
      runInputs,
      client: metadataClient,
      workspaceId,
      tailorDBPlanInputs: {
        noSchemaCheck: options.schemaCheck === false,
        migrationSkipSteps: options.migrationSkipSteps,
        awaitedMigrationRuns: run.awaitedMigrationRuns,
        migrationRecoveryProfile: options.profile,
        ...internalContext?.migrationTest,
      },
      skip: reuse?.skip,
      previousDeployments: reuse?.previousDeployments,
    });
    dropCrossDeploymentManagedDeletes(planned);
    scheduleRenamedAppDeletes(planned);
    const protection = reuse?.protection ?? (await fetchProtectedResources(client, workspaceId));
    const deployments = keepProtectedResourcesOf(planned, protection);
    for (const deployment of deployments) {
      assertResourcesFromOwnConfig(deployment.source, {
        applications: deployment.applications,
        takeovers: collectTakeovers(deploymentPlanResults(deployment)),
        applicationDeletes: deployment.app.deletes,
      });
    }
    await assertResourcesNotInUse({
      deployments,
      command: "deploy",
      protection,
      client,
      workspaceId,
    });
    assertNoSingleRunTransferHandoff(deployments);
    return { planTargets, metadataClient, runInputs, deployments, protection };
  };

  const { planTargets, metadataClient, runInputs, deployments, protection } = await plan(targets);
  assertSkipNamespacesKnown(
    options.migrationSkipSteps ?? new Map(),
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
  // and rebundles only the functions that embed `env` (see
  // `loadApplication`'s `previous` handling). TailorDB migration scripts
  // don't need this: they re-resolve `env` themselves right before executing.
  const needsUrlResolution = needsEnvRebuild(deployments, expectedLocalStaticWebsiteNames);

  const hooks = internalContext?.skipDeployedHooks ? [] : collectDeployedHooks(targets);
  const pendingDeployedHooks = hooks.map(({ ref }) => ref);
  const reviewOptions = { review: adapter.review, validate: options.validate ?? true };
  await countOpenExecutions(
    client,
    deployments.flatMap(({ workflow }) => workflow.changeSet.deletes),
  );
  let reviewedPlan = await reviewDeploymentPlans({
    ...reviewOptions,
    deployments,
    dryRun,
    missingDependentApps,
    pendingDeployedHooks,
  });
  deploySignal()?.throwIfAborted();

  if (dryRun) {
    return { status: "dryRun", ...reviewedPlan };
  }
  // Only the first review asks about missing dependent apps; the URL rebuild's plan omits them.
  const missingDependentAppWarnings = reviewedPlan.warnings.filter(
    ({ type }) => type === "missingDependentApp",
  );

  // Validate TailorDB's migration state before anything is applied, so a
  // stale migration checkpoint or schema fails the deploy with nothing yet
  // mutated -- not after the prerequisite resources below are already
  // created or updated.
  await preflightAllTailorDB(client, deployments);

  const applied = await deployStep(async (): Promise<RemainingApplyResult> => {
    // secretManager/staticWebsite/aiGateway/idp/auth's prerequisite resources
    // can never reference a static website's URL, so applying them first is
    // safe -- and it means a site this same deploy creates already exists by
    // the time env is read again below.
    await applyPrerequisiteResources(client, deployments);
    if (!needsUrlResolution) return await applyRemainingResources(client, deployments);

    reportDeployProgress({ type: "rebuildingForStaticWebsiteUrls" });
    // Reuses everything from the first build except `env` resolution and
    // the bundles it feeds -- see `loadApplication`'s `previous` handling
    // for what that skips.
    const rebuiltTargets = await build(targets);
    assertUniqueGlobalResourceNames(rebuiltTargets);
    // None of REUSABLE_PLAN_KINDS's plans can change from this
    // rebuild, and each was already confirmed once
    // above -- reuse them instead of re-querying the platform and
    // re-diffing them for a second time in the same deploy.
    const rebuilt = await plan(rebuiltTargets, {
      skip: new Set(REUSABLE_PLAN_KINDS),
      previousDeployments: deployments,
      protection,
    });
    assertEnvResolvedAfterRebuild(rebuilt.deployments, expectedLocalStaticWebsiteNames);
    reviewedPlan = await reviewDeploymentPlans({
      ...reviewOptions,
      deployments: rebuilt.deployments,
      confirmedDeployments: deployments,
    });
    return await deployStep(() => applyRemainingResources(client, rebuilt.deployments));
  });
  await recordWorkspaceSdkVersion(client, workspaceId);
  const { maintenance: tailordbMaintenance, labelRejections } = applied;
  const warnings = [
    ...reviewedPlan.warnings.filter(({ type }) => type !== "missingDependentApp"),
    ...missingDependentAppWarnings,
  ];
  const { notes, kept } = reviewedPlan;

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
            suggestion: "Fix the error and deploy again. Unchanged resources are not re-applied.",
            context: { workspaceId },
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
        profile: options.profile,
        ownCommandGroups: adapter.ownCommandGroups,
      })
    : [];
  if (labelRejections.length > 0) throw applicationLabelLimitError(labelRejections);

  const reclaimedRuns = deploySignal()?.aborted
    ? undefined
    : (
        await reclaimFinishedWorkflowRuns({
          client,
          workspaceId,
          profile: options.profile,
          now: new Date(),
        })
      )?.removed.length;

  const result: AppliedDeployResult = {
    summary: reviewedPlan.summary,
    status: "applied",
    workspaceId,
    changes: reviewedPlan.changes,
    applications: loadApplications ? deployed?.flatMap((entry) => entry.applications) : undefined,
    ...(tailordbMaintenance.length ? { tailordbMaintenance } : {}),
    ...(deployedHooks.length ? { deployedHooks } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(notes.length ? { notes } : {}),
    ...(kept ? { kept } : {}),
    ...(reports.appIdChanges.length ? { appIdChanges: reports.appIdChanges } : {}),
    ...(workspace.created ? { workspaceCreated: true } : {}),
    ...(reclaimedRuns ? { reclaimedWorkflowRuns: reclaimedRuns } : {}),
  };
  return result;
}

/** Options of a build-only `deploy()`, which bundles the functions without planning or applying. */
export type BuildOnlyDeployOptions = DeployOptions & { buildOnly: true };

/** A `configPath` that lists several configs in one string, separated by commas. */
type CommaSeparatedConfigPath = { configPath: `${string},${string}` };

/**
 * Deploy using the programmatic CLI API.
 * @param options - Deploy execution options
 * @returns The bundles of the build-only run
 * @deprecated since 2.57.0 — use an array of paths in place of a comma-separated `configPath`. codemod: v3/cli-option-names
 */
export function deploy(
  options: BuildOnlyDeployOptions & CommaSeparatedConfigPath,
): Promise<BuildOnlyDeployResult>;
/**
 * Deploy using the programmatic CLI API.
 * @param options - Deploy execution options
 * @returns The bundles of a build-only run (`TAILOR_DEPLOY_BUILD_ONLY=true`), the plan of a dry run, otherwise the applied deploy's result with the deployed applications
 * @deprecated since 2.57.0 — use an array of paths in place of a comma-separated `configPath`. codemod: v3/cli-option-names
 */
export function deploy(options: DeployOptions & CommaSeparatedConfigPath): Promise<DeployResult>;
/**
 * Deploy using the programmatic CLI API.
 * @param options - Deploy execution options
 * @returns The bundles of a build-only run (`buildOnly`, or `TAILOR_DEPLOY_BUILD_ONLY=true`), the plan of a dry run, otherwise the applied deploy's result with the deployed applications
 */
export function deploy(options: BuildOnlyDeployOptions): Promise<BuildOnlyDeployResult>;
export function deploy(options?: DeployOptions): Promise<DeployResult>;
export async function deploy(options: DeployOptions = {}): Promise<DeployResult> {
  // oxlint-disable typescript/no-deprecated -- the one place that reads the deprecated names
  const { confirm, confirmAppIdMove, yes, noValidate, noCache, onProgress, ...rest } = options;
  if (yes && confirm !== undefined) {
    throw CLIError({
      code: "DEPLOY_OPTIONS_CONFLICT",
      message: "`yes: true` approves every confirmation, so it cannot be combined with `confirm`.",
      suggestion:
        "Pass `confirm` alone; `confirm: () => true` approves every confirmation as `yes: true` did.",
    });
  }
  const runOptions: DeployRunOptions = {
    ...rest,
    validate: options.validate ?? (noValidate === undefined ? undefined : !noValidate),
    cache: options.cache ?? (noCache === undefined ? undefined : !noCache),
  };
  // oxlint-enable typescript/no-deprecated
  const { workspaceId, profile } = options;
  return withWorkspaceSelection({ workspaceId, profile }, () =>
    runDeploy(
      defaultCliDeps,
      runOptions,
      { review: confirmationReview(yes ? () => true : confirm), confirmAppIdMove, onProgress },
      { loadApplications: true },
    ),
  );
}
