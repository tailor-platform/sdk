import { errorToJson } from "#/cli/errors/error-json";
import { reportWarning } from "#/cli/errors/warnings";
import { type NamespacedNames, namespacedNames } from "#/cli/tailordb/publish-events";
import { withSpan } from "#/cli/telemetry/index";
import { applyAIGateway, type planAIGateway } from "./aigateway";
import {
  applicationLabelLimitError,
  applyApplication,
  recomposeApplication,
  type ApplicationLabelRejection,
  type planApplication,
} from "./application";
import { applyAuth, type planAuth } from "./auth";
import { type DeploymentSource, sourceApplicationName, sourcePath } from "./deployment-target";
import { applyExecutor, type planExecutor } from "./executor";
import { applyFunctionRegistry, type planFunctionRegistry } from "./function-registry";
import { applyIdP, type planIdP } from "./idp";
import {
  type DeployOwner,
  type DroppedOnAppLabels,
  MAKE_ROOM_FOR_LABELS,
  onAppLabelledResourceOf,
  withMetadataWriteBatch,
} from "./label";
import { MANAGED_RESOURCE_LABELS } from "./managed-resource-type";
import { readPreviousFunctions } from "./previous-functions";
import { applyPipeline, type planPipeline } from "./resolver";
import { applySecretManager, type planSecretManager } from "./secret-manager";
import { applyStaticWebsite, type planStaticWebsite } from "./staticwebsite";
import {
  applyTailorDB,
  preflightTailorDB,
  type MaintenanceModeRelease,
  type planTailorDB,
} from "./tailordb";
import {
  applyTailorDBReplication,
  type TailorDBReplicationPlanResult,
} from "./tailordb-replication";
import { applyWorkflow, type planWorkflow } from "./workflow";
import {
  applyWorkflowJobFunctionExecutionPolicy,
  type planWorkflowJobFunctionExecutionPolicy,
} from "./workflow-execution-policy";
import type { OperatorClient } from "#/cli/platform/client";
import type { ConfigServices, EnvOverrides } from "#/cli/services/application";
import type { DeployApplication } from "./deploy-application";
import type { KeptResource } from "./protection-label";
import type { MaintenanceReport } from "./tailordb/migration-timing";

/** How long one config's TailorDB migrations kept tables in maintenance mode. */
export interface TailorDBMaintenance extends MaintenanceReport {
  /** The application a `defineConfig()` config deploys; omitted for a workspace config. */
  application?: string;
}

export type PlannedDeployment = {
  /** The config file the deployment builds. */
  readonly source: DeploymentSource;
  /** The services the deployment's config defines. */
  readonly application: Readonly<ConfigServices>;
  /** `env` values each service uses in place of the root values with the same keys. */
  readonly envOverrides: EnvOverrides;
  /** Applications the deployment plans. */
  readonly applications: ReadonlyArray<DeployApplication>;
  /** Owner of the resources the deployment manages. */
  readonly owner: DeployOwner;
  /**
   * Whether every resource is force-reapplied because an owned resource's
   * `sdk-version` label mismatches the running SDK. Computed once per deploy
   * and reused as-is on a conditional rebuild's replan (see
   * {@link REUSABLE_PLAN_KINDS}'s doc comment): recomputing it there could flip
   * it to `false` if the prerequisite-resource apply already refreshed the
   * one stale label that made it `true`, silently dropping a force-reapply
   * the user already confirmed.
   */
  readonly forceApplyAll: boolean;
  /** The protected resources the deployment leaves in place although its config omits them. */
  readonly kept: ReadonlyArray<KeptResource>;
  readonly functionRegistry: Awaited<ReturnType<typeof planFunctionRegistry>>;
  readonly tailorDB: Awaited<ReturnType<typeof planTailorDB>>;
  readonly staticWebsite: Awaited<ReturnType<typeof planStaticWebsite>>;
  readonly aiGateway: Awaited<ReturnType<typeof planAIGateway>>;
  readonly tailorDBReplication: TailorDBReplicationPlanResult;
  readonly idp: Awaited<ReturnType<typeof planIdP>>;
  readonly auth: Awaited<ReturnType<typeof planAuth>>;
  readonly pipeline: Awaited<ReturnType<typeof planPipeline>>;
  readonly app: Awaited<ReturnType<typeof planApplication>>;
  readonly executor: Awaited<ReturnType<typeof planExecutor>>;
  readonly workflow: Awaited<ReturnType<typeof planWorkflow>>;
  readonly workflowExecutionPolicy: Awaited<
    ReturnType<typeof planWorkflowJobFunctionExecutionPolicy>
  >;
  readonly secretManager: Awaited<ReturnType<typeof planSecretManager>>;
};

export type PlanResults = Omit<
  PlannedDeployment,
  "source" | "application" | "envOverrides" | "applications" | "owner" | "forceApplyAll" | "kept"
>;

function keptTables(kept: ReadonlyArray<KeptResource>): NamespacedNames {
  return namespacedNames(
    kept.flatMap(({ resourceType, name, namespace }) =>
      resourceType === "tailordb.type" && namespace !== undefined ? [{ namespace, name }] : [],
    ),
  );
}

/**
 * Resource kinds whose plan cannot change between a deploy's first plan and
 * the conditional rebuild `deployInternal` runs when `env` still holds an
 * unresolved static website URL: none of them embed `env` or this run's
 * rebuilt bundle content, so the rebuild reuses each one's already-confirmed
 * plan result instead of re-querying the platform and re-diffing it.
 */
export const REUSABLE_PLAN_KINDS = [
  "tailorDB",
  "secretManager",
  "aiGateway",
  "tailorDBReplication",
  "staticWebsite",
  "workflowExecutionPolicy",
  "idp",
  "auth",
] as const satisfies ReadonlyArray<keyof PlanResults>;

export type ReusablePlanKind = (typeof REUSABLE_PLAN_KINDS)[number];

export function deploymentPlanResults(deployment: PlannedDeployment): PlanResults {
  const {
    source: _source,
    application: _application,
    envOverrides: _envOverrides,
    applications: _applications,
    owner: _owner,
    forceApplyAll: _forceApplyAll,
    kept: _kept,
    ...results
  } = deployment;
  return results;
}

function forEachDeployment(
  deployments: ReadonlyArray<PlannedDeployment>,
  apply: (deployment: PlannedDeployment) => Promise<unknown>,
): Promise<void> {
  return (async () => {
    for (const deployment of deployments) {
      await apply(deployment);
    }
  })();
}

function makeStep(deployments: ReadonlyArray<PlannedDeployment>) {
  return (
    name: string,
    apply: (deployment: PlannedDeployment) => Promise<unknown>,
  ): Promise<void> => withSpan(name, () => forEachDeployment(deployments, apply));
}

/**
 * Validate every deployment's TailorDB migration state before anything else
 * is applied, so a stale migration checkpoint or schema fails the deploy with
 * nothing yet mutated -- instead of after prerequisite resources (secret
 * manager, static website, AI gateway, IdP, auth) are already created or
 * updated.
 * @param client - Operator client instance
 * @param deployments - Planned deployments to preflight
 */
export async function preflightAllTailorDB(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
): Promise<void> {
  await withSpan("apply.preflight", async () => {
    await forEachDeployment(deployments, (d) => preflightTailorDB(client, d.tailorDB));
  });
}

/**
 * Apply the resource kinds that a static website's URL can never reference
 * (secretManager, staticWebsite, aiGateway, idp, and auth's prerequisite
 * resources): creating them first means staticWebsite's URL already exists
 * by the time the rest of the deploy -- including a rebuild triggered by
 * `deployInternal` when `env` still holds an unresolved placeholder -- runs.
 * @param client - Operator client instance
 * @param deployments - Planned deployments to apply
 */
export async function applyPrerequisiteResources(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
): Promise<void> {
  const step = makeStep(deployments);
  await withMetadataWriteBatch(
    client,
    async (applyClient) => {
      await withSpan("apply.createUpdatePrerequisiteServices", async () => {
        await step("apply.secretManager.createUpdate", (d) =>
          applySecretManager(applyClient, d.secretManager, "create-update", d.application),
        );
        await step("apply.staticWebsite.createUpdate", (d) =>
          applyStaticWebsite(applyClient, d.staticWebsite, "create-update"),
        );
        await step("apply.aiGateway.createUpdate", (d) =>
          applyAIGateway(applyClient, d.aiGateway, "create-update"),
        );
        await step("apply.idp.createUpdate", (d) => applyIdP(applyClient, d.idp, "create-update"));
        await step("apply.auth.createUpdatePrerequisites", (d) =>
          applyAuth(applyClient, d.auth, "create-update-prerequisites"),
        );
      });
    },
    reportDroppedOnAppLabels,
  );
}

function reportDroppedOnAppLabels(dropped: DroppedOnAppLabels): void {
  const { applications } = dropped;
  const { resourceType, name } = onAppLabelledResourceOf(dropped.trn);
  reportWarning({
    type: "onAppLabelsDropped",
    message: `${MANAGED_RESOURCE_LABELS[resourceType]} "${name}" has no room for more labels, so it is not labelled for these applications: ${applications.join(", ")}.`,
    suggestion: MAKE_ROOM_FOR_LABELS,
    context: { resourceType, name, applications },
  });
}

type HeldMaintenanceMode = {
  deployment: PlannedDeployment;
  release: MaintenanceModeRelease;
};

/**
 * Lift every maintenance mode a TailorDB apply held, even when one fails.
 * @param client - Operator client instance
 * @param held - Maintenance modes held by the deployments' TailorDB applies
 * @param applyFailed - Whether the deploy already failed, so its error wins
 * @returns Maintenance reports produced when the held restrictions were lifted
 */
async function releaseMaintenanceModes(
  client: OperatorClient,
  held: ReadonlyArray<HeldMaintenanceMode>,
  applyFailed: boolean,
): Promise<TailorDBMaintenance[]> {
  const maintenance: TailorDBMaintenance[] = [];
  let firstError: { error: unknown } | undefined;
  for (const { deployment, release } of held) {
    try {
      const report = await release(client);
      if (report) maintenance.push(maintenanceOf(deployment, report));
    } catch (error) {
      if (!applyFailed && !firstError) {
        firstError = { error };
        continue;
      }
      reportWarning({
        type: "migrationRestorationFailed",
        message: `Could not lift the maintenance mode of TailorDB tables: ${
          error instanceof Error ? error.message : String(error)
        }`,
        context: {
          application: sourceApplicationName(deployment.source),
          configPath: sourcePath(deployment.source),
          error: errorToJson(error).error,
        },
      });
    }
  }
  if (firstError) throw firstError.error;
  if (applyFailed) return maintenance;
  const recomposed = new Set<PlannedDeployment>();
  for (const { deployment } of held) {
    if (recomposed.has(deployment)) continue;
    recomposed.add(deployment);
    await recomposeApplication(client, deployment.app);
  }
  return maintenance;
}

/** What {@link applyRemainingResources} returns after applying the remaining resources. */
export type RemainingApplyResult = {
  /** Maintenance windows of the applications whose TailorDB migrations ran, in deploy order. */
  maintenance: TailorDBMaintenance[];
  /** Applications whose labels the platform rejected for their count. */
  labelRejections: ApplicationLabelRejection[];
};

/**
 * Apply every resource kind not covered by {@link applyPrerequisiteResources}.
 * @param client - Operator client instance
 * @param deployments - Planned deployments to apply
 * @returns Maintenance windows and rejected application labels
 */
export async function applyRemainingResources(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
): Promise<RemainingApplyResult> {
  const held: HeldMaintenanceMode[] = [];
  const labelRejections: ApplicationLabelRejection[] = [];
  let maintenance: TailorDBMaintenance[];
  try {
    maintenance = await applyRemainingResourcesHoldingMaintenanceMode(client, deployments, {
      held,
      labelRejections,
    });
  } catch (error) {
    await releaseMaintenanceModes(client, held, true);
    throw error;
  }
  const released = await releaseMaintenanceModes(client, held, false);
  const order = new Map(
    deployments.map((deployment, index) => [sourceApplicationName(deployment.source), index]),
  );
  return {
    maintenance: [...maintenance, ...released].toSorted(
      (a, b) => (order.get(a.application) ?? 0) - (order.get(b.application) ?? 0),
    ),
    labelRejections,
  };
}

function maintenanceOf(
  deployment: PlannedDeployment,
  report: MaintenanceReport,
): TailorDBMaintenance {
  const application = sourceApplicationName(deployment.source);
  return application === undefined ? report : { application, ...report };
}

type RemainingApplyOutcomes = {
  held: HeldMaintenanceMode[];
  labelRejections: ApplicationLabelRejection[];
};

async function applyRemainingResourcesHoldingMaintenanceMode(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
  outcomes: RemainingApplyOutcomes,
): Promise<TailorDBMaintenance[]> {
  const { held, labelRejections } = outcomes;
  const step = makeStep(deployments);
  const maintenance: TailorDBMaintenance[] = [];

  await withMetadataWriteBatch(
    client,
    async (applyClient) => {
      await withSpan("apply.createUpdateServices", async () => {
        const previousFunctions = await readPreviousFunctions(applyClient, deployments);
        try {
          await step("apply.functionRegistry.createUpdate", (d) =>
            applyFunctionRegistry(
              applyClient,
              d.functionRegistry,
              "create-update",
              previousFunctions?.sentUpdatesOf(d),
            ),
          );
          await step("apply.tailorDBReplication.prepare", (d) =>
            applyTailorDBReplication(applyClient, d.tailorDBReplication, "prepare"),
          );
          await step("apply.tailorDB.createUpdate", async (d) => {
            const report = await applyTailorDB(applyClient, d.tailorDB, "create-update", {
              keptTables: keptTables(d.kept),
              holdMaintenanceMode: (release) => held.push({ deployment: d, release }),
              previousFunctions: previousFunctions?.startTables(d),
            });
            previousFunctions?.finishTables(d);
            if (report) maintenance.push(maintenanceOf(d, report));
          });
        } catch (error) {
          await previousFunctions?.settleAfterFailure();
          throw error;
        }
        await step("apply.tailorDBReplication.createUpdate", (d) =>
          applyTailorDBReplication(applyClient, d.tailorDBReplication, "create-update"),
        );
        await step("apply.auth.createUpdateDependents", (d) =>
          applyAuth(applyClient, d.auth, "create-update-dependents"),
        );
        await step("apply.pipeline.createUpdate", (d) =>
          applyPipeline(applyClient, d.pipeline, "create-update"),
        );
      });

      await withSpan("apply.deleteSubgraphResources", () =>
        deleteInOrder(applyClient, deployments, SUBGRAPH_RESOURCE_DELETES),
      );

      await withSpan("apply.createUpdateApplication", async () => {
        await forEachDeployment(deployments, async (d) => {
          labelRejections.push(...(await applyApplication(applyClient, d.app, "create-update")));
        });
      });

      await withSpan("apply.createUpdateDependentServices", async () => {
        await step("apply.executor.createUpdate", (d) =>
          applyExecutor(applyClient, d.executor, "create-update"),
        );
        // Execution policies must exist before workflow job functions that reference
        // them by key, otherwise the runtime rejects the dispatch as an unknown key.
        await step("apply.workflowExecutionPolicy.createUpdate", (d) =>
          applyWorkflowJobFunctionExecutionPolicy(
            applyClient,
            d.workflowExecutionPolicy,
            "create-update",
          ),
        );
        await step("apply.workflow.createUpdate", (d) =>
          applyWorkflow(applyClient, d.workflow, "create-update"),
        );
      });
    },
    reportDroppedOnAppLabels,
  );

  for (const { kinds, inSpan } of DELETION_WINDOWS) {
    await inSpan(() => deleteInOrder(client, deployments, PLAN_DELETES, kinds));
  }
  return maintenance;
}

type PlanKind = keyof PlanResults;

type PlanDelete = (client: OperatorClient, plans: PlanResults) => Promise<unknown>;

const PLAN_DELETES: Record<PlanKind, PlanDelete> = {
  workflow: (client, plans) => applyWorkflow(client, plans.workflow, "delete"),
  workflowExecutionPolicy: (client, plans) =>
    applyWorkflowJobFunctionExecutionPolicy(client, plans.workflowExecutionPolicy, "delete"),
  executor: (client, plans) => applyExecutor(client, plans.executor, "delete"),
  staticWebsite: (client, plans) => applyStaticWebsite(client, plans.staticWebsite, "delete"),
  aiGateway: (client, plans) => applyAIGateway(client, plans.aiGateway, "delete"),
  tailorDBReplication: (client, plans) =>
    applyTailorDBReplication(client, plans.tailorDBReplication, "delete"),
  app: (client, plans) => applyApplication(client, plans.app, "delete"),
  pipeline: (client, plans) => applyPipeline(client, plans.pipeline, "delete-services"),
  auth: (client, plans) => applyAuth(client, plans.auth, "delete-services"),
  idp: (client, plans) => applyIdP(client, plans.idp, "delete-services"),
  tailorDB: (client, plans) => applyTailorDB(client, plans.tailorDB, "delete-services"),
  functionRegistry: (client, plans) =>
    applyFunctionRegistry(client, plans.functionRegistry, "delete"),
  secretManager: (client, plans) => applySecretManager(client, plans.secretManager, "delete"),
};

/** Deletes of the resources in a service, which must finish before the service's delete. */
const SUBGRAPH_RESOURCE_DELETES: Partial<Record<PlanKind, PlanDelete>> = {
  pipeline: (client, plans) => applyPipeline(client, plans.pipeline, "delete-resources"),
  auth: (client, plans) => applyAuth(client, plans.auth, "delete-resources"),
  idp: (client, plans) => applyIdP(client, plans.idp, "delete-resources"),
};

/**
 * Remove runs these right before a kind's delete; deploy runs them earlier, and its TailorDB
 * create-update deletes tables.
 */
const REMOVAL_PRE_DELETES: Partial<Record<PlanKind, PlanDelete>> = {
  tailorDBReplication: (client, plans) =>
    applyTailorDBReplication(client, plans.tailorDBReplication, "prepare"),
  ...SUBGRAPH_RESOURCE_DELETES,
  tailorDB: (client, plans) => applyTailorDB(client, plans.tailorDB, "delete-resources"),
};

type DeletionWindow = {
  kinds: ReadonlyArray<PlanKind>;
  inSpan: (deletes: () => Promise<void>) => Promise<void>;
};

/**
 * Deploy and remove delete in this order, so a kind goes after every kind whose resources can
 * use it.
 */
const DELETION_WINDOWS: ReadonlyArray<DeletionWindow> = [
  {
    kinds: [
      "workflow",
      "workflowExecutionPolicy",
      "executor",
      "staticWebsite",
      "aiGateway",
      "tailorDBReplication",
    ],
    inSpan: (deletes) => withSpan("apply.deleteDependentServices", deletes),
  },
  { kinds: ["app"], inSpan: (deletes) => withSpan("apply.deleteApplication", deletes) },
  {
    kinds: ["pipeline", "auth", "idp", "tailorDB"],
    inSpan: (deletes) => withSpan("apply.deleteSubgraphServices", deletes),
  },
  {
    kinds: ["functionRegistry", "secretManager"],
    inSpan: (deletes) => withSpan("apply.cleanup", deletes),
  },
];

const DELETION_ORDER = DELETION_WINDOWS.flatMap(({ kinds }) => kinds);

async function deleteInOrder(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
  deletes: Partial<Record<PlanKind, PlanDelete>>,
  kinds: ReadonlyArray<PlanKind> = DELETION_ORDER,
): Promise<void> {
  for (const kind of kinds) {
    const apply = deletes[kind];
    if (apply) await forEachDeployment(deployments, (d) => apply(client, d));
  }
}

/**
 * Delete every planned resource of an application being removed: each kind in the order deploy
 * deletes kinds, right after its removal-only deletes.
 * @param client - Operator client instance
 * @param plans - Plans of the application's resources, planned for removal
 */
export async function applyRemovalPlans(client: OperatorClient, plans: PlanResults): Promise<void> {
  for (const kind of DELETION_ORDER) {
    await REMOVAL_PRE_DELETES[kind]?.(client, plans);
    await PLAN_DELETES[kind](client, plans);
  }
}

/**
 * Apply planned deploy changes for one or more applications in one shot:
 * {@link preflightAllTailorDB}, {@link applyPrerequisiteResources}, then
 * {@link applyRemainingResources}. `deployInternal` calls the three parts
 * separately instead, so it can rebuild between the last two when a static
 * website was just created.
 * @param client - Operator client instance
 * @param deployments - Planned deployments to apply
 */
export async function applyDeploymentPlans(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
): Promise<void> {
  await preflightAllTailorDB(client, deployments);
  await applyPrerequisiteResources(client, deployments);
  const { labelRejections } = await applyRemainingResources(client, deployments);
  if (labelRejections.length > 0) throw applicationLabelLimitError(labelRejections);
}
