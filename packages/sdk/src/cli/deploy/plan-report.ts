import { formatMigrationNumber } from "#/cli/tailordb/migrate/migration-number";
import { logger, styles } from "#/cli/ui/logger";
import { deploymentPlanResults, type PlannedDeployment, type PlanResults } from "./apply-phases";
import { formatAuthHookChangeEntries } from "./auth";
import {
  formatPlanSummary,
  summarizeChangeSets,
  type ChangeSet,
  type HasName,
  type PlanSummary,
  type UpdateAnnotation,
} from "./change-set";
import { buildPlannedExecutorsByName, formatExecutorChangeEntries } from "./executor";
import { splitFunctionRegistryChanges } from "./function-registry";
import {
  ACTION_SYMBOLS,
  buildGroupedDisplayLines,
  extractServiceActions,
  formatChangeSetEntries,
  type GroupedDisplayEntry,
  type NamespaceAction,
} from "./grouped-display";
import {
  MANAGED_RESOURCE_LABELS,
  openExecutionsNote,
  type ManagedResourceType,
  type OpenExecutions,
} from "./managed-resource-type";
import {
  collectOwnerConflicts,
  collectTakeovers,
  collectUnmanagedResources,
  countLabelRefreshes,
  MANAGED_RESOURCES,
} from "./managed-resources";
import { keptResourceLines } from "./protected-resources";
import { formatResolverChangeEntries } from "./resolver";
import { formatTailorDBResourceChangeEntries } from "./tailordb";
import { formatWorkflowChangeEntries } from "./workflow";
import type { InProgressMigration } from "#/cli/tailordb/migrate/types";
import type {
  ImportantResourceDeletion,
  MissingDependentApp,
  OwnerConflict,
  TakeoverConfirmation,
  UnmanagedResource,
  WorkspaceTakeover,
} from "./confirm";
import type { DeployedHookRef } from "./deployed-hooks";
import type { DeploymentConfirmations, PendingConfirmations } from "./pending-confirmations";
import type { KeptResource } from "./protection-label";
import type { CustomDomainNoteKind } from "./staticwebsite";
export type DeploymentPlanOptions = {
  dryRun?: boolean | undefined;
  pendingDeployedHooks?: readonly DeployedHookRef[] | undefined;
};

type JsonPlanPayload = {
  summary: PlanSummary;
  changes: Array<
    Pick<GroupedDisplayEntry, "action" | "name" | "labels" | "namespace" | keyof UpdateAnnotation>
  >;
  warnings: Array<{
    type: "unmanaged" | "skippedSecret";
    resourceType: ManagedResourceType;
    name: string;
    /** Set on an unmanaged resource that a workspace config manages. */
    managedBy?: "workspace";
  }>;
  conflicts: Array<{
    resourceType: ManagedResourceType;
    name: string;
    currentOwner: string;
  }>;
  /** Resources an application config deployed that a workspace config takes over or deletes. */
  takeovers?:
    | Array<{
        resourceType: ManagedResourceType;
        name: string;
        action: WorkspaceTakeover["action"];
        currentOwner?: string | undefined;
      }>
    | undefined;
  /** Custom domains that produced no change, with the reason. */
  notes: Array<{
    type: CustomDomainNoteKind;
    resourceType: ManagedResourceType;
    name: string;
    message: string;
  }>;
  /** Protected resources the deploy leaves in place; left out when there are none. */
  kept?: KeptResource[] | undefined;
  /**
   * Multi-step TailorDB migrations an earlier deploy left in progress; left out when there are none.
   *
   * **Beta:** This API may change in future releases.
   */
  inProgressMigrations?: InProgressMigration[] | undefined;
};

type JsonUnmanagedWarning = JsonPlanPayload["warnings"][number] & { type: "unmanaged" };
type JsonOwnerConflict = JsonPlanPayload["conflicts"][number];
type JsonTakeover = NonNullable<JsonPlanPayload["takeovers"]>[number];

type MissingDependentAppWarning = Pick<
  MissingDependentApp,
  "resourceType" | "namespace" | "name" | "appId" | "reason"
> & {
  type: "missingDependentApp";
  /** Set only on the records about a workflow's jobs. */
  scope?: "jobs" | undefined;
};

type JsonDeletion = {
  /** How many executions of a deleted workflow have not ended; left out when none are open. */
  openExecutions?: OpenExecutions;
};

/** Something applying the plan asks to confirm. */
type JsonConfirmation =
  | {
      type: "migrationCheckpointReset";
      resourceType: "tailordb.service";
      name: string;
      from: number;
      to: number;
    }
  | MissingDependentAppWarning
  | (JsonOwnerConflict & { type: "ownerConflict" })
  | JsonUnmanagedWarning
  | (JsonTakeover & JsonDeletion & { type: "takeover" })
  | (JsonDeletion & {
      type: ImportantResourceDeletion["action"];
      resourceType: ManagedResourceType;
      name: string;
      namespace?: string;
    });

/** The planned changes of every config in a deploy run, and what applying them asks to confirm. */
export interface DeployPlan extends Omit<JsonPlanPayload, "warnings"> {
  warnings: Array<JsonPlanPayload["warnings"][number] | MissingDependentAppWarning>;
  confirmations: JsonConfirmation[];
  /** Hooks that run after apply; left out when there are none. */
  pendingDeployedHooks?: readonly DeployedHookRef[] | undefined;
}

type ConfirmationReport = {
  json: JsonConfirmation;
  /** The lines listing it in the text plan; empty when a preceding entry's lines cover it. */
  lines: string[];
};

type PlanReport = {
  summary: PlanSummary;
  json: JsonPlanPayload;
  lines: string[];
};

type PlainChangeSet = {
  changeSet: Pick<
    ChangeSet<HasName, HasName, HasName, HasName>,
    "creates" | "updates" | "deletes" | "replaces" | "lines"
  >;
  label: string;
};

/**
 * List the change sets the plan reports without grouping them by service.
 * @param results - Planned results across all services
 * @returns Change sets the text plan lists before and after the grouped sections
 */
function plainChangeSetsOf(results: PlanResults): {
  beforeGroups: PlainChangeSet[];
  afterGroups: PlainChangeSet[];
} {
  return {
    beforeGroups: [
      { changeSet: results.staticWebsite.changeSet, label: "staticWebsite" },
      { changeSet: results.staticWebsite.customDomainChangeSet, label: "customDomain" },
      {
        changeSet: results.staticWebsite.customDomainTransferChangeSet,
        label: "customDomainTransfer",
      },
      { changeSet: results.aiGateway.changeSet, label: "aiGateway" },
      { changeSet: results.app, label: "application" },
    ],
    afterGroups: [
      {
        changeSet: results.tailorDBReplication.changeSet.destination,
        label: "tailordbReplicationDestination",
      },
      {
        changeSet: results.tailorDBReplication.changeSet.replication,
        label: "tailordbReplication",
      },
      { changeSet: results.secretManager.vaultChangeSet, label: "vault" },
      { changeSet: results.secretManager.secretChangeSet, label: "secret" },
    ],
  };
}

function buildPlanReport(
  deployment: PlannedDeployment,
  confirmationLines: readonly string[] = [],
): PlanReport {
  const results = deploymentPlanResults(deployment);
  const { kept } = deployment;
  const plainChangeSets = plainChangeSetsOf(results);
  const namespacedEntries = (
    resourceType: Exclude<ManagedResourceType, "workflow_job_function">,
    label: string,
  ) => {
    const resource = MANAGED_RESOURCES[resourceType];
    return formatChangeSetEntries(resource.changeSetOf(results), [label], (item) =>
      resource.namespace?.of(item),
    );
  };
  const executorEntries = formatExecutorChangeEntries(
    results.executor.changeSet,
    buildPlannedExecutorsByName(results.executor.changeSet),
    results.functionRegistry.executorFunctionChanges,
  );
  const resolverEntries = formatResolverChangeEntries(
    results.pipeline.changeSet.resolver,
    results.functionRegistry.resolverFunctionChanges,
  );
  const workflowResourceEntries = formatWorkflowChangeEntries(
    results.workflow.changeSet,
    results.functionRegistry.workflowJobChanges,
    results.workflow.jobFunctionDeletes,
  );
  const workflowExecutionPolicyEntries = formatChangeSetEntries(
    results.workflowExecutionPolicy.changeSet,
    ["executionPolicy"],
  );
  const workflowEntries: GroupedDisplayEntry[] = [
    ...workflowResourceEntries,
    ...workflowExecutionPolicyEntries,
  ];
  const authHookEntries = formatAuthHookChangeEntries(
    results.auth.changeSet.authHook,
    results.functionRegistry.authHookFunctionChanges,
  );
  const tailorDBResourceEntries = formatTailorDBResourceChangeEntries(
    results.tailorDB.changeSet.type,
    results.tailorDB.changeSet.gqlPermission,
  );
  const checkpointRepairEntries: GroupedDisplayEntry[] =
    results.tailorDB.context.checkpointRepairs.map((repair) => ({
      action: "update",
      symbol: ACTION_SYMBOLS.update,
      name: `migration checkpoint ${formatMigrationNumber(repair.from)} → ${formatMigrationNumber(repair.to)}`,
      labels: ["migrationCheckpoint"],
      namespace: repair.namespace,
    }));
  const tailorDBEntries: GroupedDisplayEntry[] = [
    ...tailorDBResourceEntries,
    ...checkpointRepairEntries,
  ];
  const pipelineEntries: GroupedDisplayEntry[] = [...resolverEntries];
  const idpEntries: GroupedDisplayEntry[] = [...namespacedEntries("idp.client", "client")];
  const authEntries: GroupedDisplayEntry[] = [
    ...namespacedEntries("auth.idp_config", "idpConfig"),
    ...namespacedEntries("auth.user_profile_config", "userProfileConfig"),
    ...namespacedEntries("auth.machine_user", "machineUser"),
    ...authHookEntries,
    ...namespacedEntries("auth.oauth2_client", "oauth2Client"),
    ...namespacedEntries("auth.scim", "scimConfig"),
    ...namespacedEntries("auth.scim_resource", "scimResource"),
    ...formatChangeSetEntries(results.auth.changeSet.connection, ["connection"]),
  ];

  const { otherChanges: otherFunctionRegistryChanges } = splitFunctionRegistryChanges(
    results.functionRegistry.changeSet,
  );
  const tailorDBServiceActions = extractServiceActions(results.tailorDB.changeSet.service);
  const pipelineServiceActions = extractServiceActions(results.pipeline.changeSet.service);
  const idpServiceActions = extractServiceActions(results.idp.changeSet.service);
  const authServiceActions = extractServiceActions(results.auth.changeSet.service);

  const allDisplayEntries = [
    ...tailorDBEntries,
    ...pipelineEntries,
    ...executorEntries,
    ...workflowEntries,
    ...idpEntries,
    ...authEntries,
  ];
  const allServiceActions = [
    ...tailorDBServiceActions,
    ...pipelineServiceActions,
    ...idpServiceActions,
    ...authServiceActions,
  ];
  const summary = summarizePlanResults(results, allDisplayEntries, allServiceActions);

  const allUnmanaged = collectUnmanagedResources(results);
  const allConflicts = collectOwnerConflicts(results);
  const allTakeovers = collectTakeovers(results);

  const serviceEntries = (serviceActions: ReadonlyArray<NamespaceAction>, label: string) =>
    serviceActions.map((serviceAction) => ({
      ...serviceAction,
      labels: [label],
      namespace: undefined,
    }));
  const allEntries = [
    ...allDisplayEntries,
    ...serviceEntries(tailorDBServiceActions, "tailorDB"),
    ...serviceEntries(pipelineServiceActions, "pipeline"),
    ...serviceEntries(idpServiceActions, "idp"),
    ...serviceEntries(authServiceActions, "auth"),
    ...formatChangeSetEntries(otherFunctionRegistryChanges),
    ...[...plainChangeSets.beforeGroups, ...plainChangeSets.afterGroups].flatMap(
      ({ changeSet, label }) => formatChangeSetEntries(changeSet, [label]),
    ),
  ];
  const changes = allEntries.map(
    ({ action, name, labels, namespace, forcedBySdkVersion, leavesMaintenanceMode }) => ({
      action,
      name,
      labels,
      namespace,
      ...(forcedBySdkVersion && { forcedBySdkVersion }),
      ...(leavesMaintenanceMode && { leavesMaintenanceMode }),
    }),
  );
  const warnings = [
    ...allUnmanaged.map(unmanagedWarning),
    ...results.secretManager.skippedSecrets.map((name) => ({
      type: "skippedSecret" as const,
      resourceType: "secret.secret" as const,
      name,
    })),
  ];
  const conflicts = allConflicts.map(ownerConflictEntry);

  const allLines: string[] = [
    ...buildGroupedDisplayLines(
      results.functionRegistry.changeSet.title,
      formatChangeSetEntries(otherFunctionRegistryChanges),
    ),
    ...plainChangeSets.beforeGroups.flatMap(({ changeSet }) => changeSet.lines()),
    ...buildGroupedDisplayLines("TailorDB", tailorDBEntries, tailorDBServiceActions),
    ...buildGroupedDisplayLines("Resolver", pipelineEntries, pipelineServiceActions),
    ...buildGroupedDisplayLines("Executor", executorEntries),
    ...buildGroupedDisplayLines("Workflow", workflowEntries),
    ...buildGroupedDisplayLines("IdP", idpEntries, idpServiceActions),
    ...buildGroupedDisplayLines("Auth", authEntries, authServiceActions),
    ...plainChangeSets.afterGroups.flatMap(({ changeSet }) => changeSet.lines()),
  ];

  if (results.secretManager.skippedSecrets.length > 0) {
    allLines.push(styles.bold("Secret Manager secrets (skipped - no value provided):"));
    for (const name of results.secretManager.skippedSecrets) {
      allLines.push(`  ${styles.dim("○")} ${name}`);
    }
  }

  const customDomainNotes = results.staticWebsite.customDomainNotes;
  if (customDomainNotes.length > 0) {
    allLines.push(styles.bold("Custom domains (no change):"));
    for (const note of customDomainNotes) {
      allLines.push(`  ${styles.dim("\u25cb")} ${note.domain} \u2014 ${note.message}`);
    }
  }

  allLines.push(...keptResourceLines(kept), ...confirmationLines);
  allLines.push(formatPlanSummary(summary));

  const notes = customDomainNotes.map((note) => ({
    type: note.kind,
    resourceType: "staticwebsite.custom_domain_transfer" as const,
    name: note.domain,
    message: note.message,
  }));

  const { stepsInProgress } = results.tailorDB.context;
  return {
    summary,
    json: {
      summary,
      changes,
      warnings,
      conflicts,
      ...(allTakeovers.length > 0 && { takeovers: allTakeovers.map(takeoverEntry) }),
      notes,
      ...(kept.length > 0 && { kept: [...kept] }),
      ...(stepsInProgress && { inProgressMigrations: stepsInProgress }),
    },
    lines: allLines,
  };
}

/**
 * Summarize plan counts from display entries, service actions, and non-grouped changesets.
 * @param results - Planned apply results
 * @param displayEntries - All grouped display entries across sections
 * @param serviceActions - All service-level namespace actions
 * @returns Aggregated plan summary
 */
export function summarizePlanResults(
  results: PlanResults,
  displayEntries: ReadonlyArray<GroupedDisplayEntry>,
  serviceActions: ReadonlyArray<NamespaceAction>,
): PlanSummary {
  const summary: PlanSummary = {
    create: 0,
    update: 0,
    delete: 0,
    replace: 0,
    forcedBySdkVersion: 0,
    labelRefreshes: countLabelRefreshes(results),
  };

  // Count grouped display entries and service-level actions (shown as namespace headers)
  for (const entry of [...displayEntries, ...serviceActions]) {
    summary[entry.action] += 1;
    if (entry.forcedBySdkVersion) {
      summary.forcedBySdkVersion += 1;
    }
  }

  const { otherChanges } = splitFunctionRegistryChanges(results.functionRegistry.changeSet);
  const { beforeGroups, afterGroups } = plainChangeSetsOf(results);
  const nonGrouped = summarizeChangeSets([
    otherChanges,
    ...[...beforeGroups, ...afterGroups].map(({ changeSet }) => changeSet),
  ]);

  return sumPlanSummaries([summary, nonGrouped]);
}
function sumPlanSummaries(summaries: ReadonlyArray<PlanSummary>): PlanSummary {
  return summaries.reduce<PlanSummary>(
    (acc, summary) => ({
      create: acc.create + summary.create,
      update: acc.update + summary.update,
      delete: acc.delete + summary.delete,
      replace: acc.replace + summary.replace,
      forcedBySdkVersion: acc.forcedBySdkVersion + summary.forcedBySdkVersion,
      labelRefreshes: acc.labelRefreshes + summary.labelRefreshes,
    }),
    { create: 0, update: 0, delete: 0, replace: 0, forcedBySdkVersion: 0, labelRefreshes: 0 },
  );
}

function unmanagedWarning(resource: UnmanagedResource): JsonUnmanagedWarning {
  const { resourceType, resourceName, managedBy } = resource;
  return { type: "unmanaged", resourceType, name: resourceName, ...(managedBy && { managedBy }) };
}

function ownerConflictEntry(conflict: OwnerConflict): JsonOwnerConflict {
  const { resourceType, resourceName, currentOwner } = conflict;
  return { resourceType, name: resourceName, currentOwner };
}

function takeoverEntry(takeover: WorkspaceTakeover): JsonTakeover {
  const { resourceType, resourceName, action, currentOwner } = takeover;
  return { resourceType, name: resourceName, action, ...(currentOwner && { currentOwner }) };
}

function resourceRef(label: string, name: string): string {
  return `${styles.bold(label)} "${name}"`;
}

function confirmationLine(subject: string, outcome: string): string {
  return `  ${styles.warning("!")} ${subject} — ${outcome}`;
}

function deletionConfirmation(deletion: ImportantResourceDeletion): JsonConfirmation {
  return {
    type: deletion.action,
    resourceType: deletion.resourceType,
    name: deletion.resourceName,
    ...(deletion.parent && { namespace: deletion.parent.resourceName }),
    ...(deletion.openExecutions && { openExecutions: deletion.openExecutions }),
  };
}

function takeoverOutcome(takeover: TakeoverConfirmation): string {
  const { action, currentOwner } = takeover;
  return action === "delete"
    ? `deleted${openExecutionsNote(takeover.openExecutions)}${currentOwner ? ` (deployed by "${currentOwner}")` : ""}`
    : `taken over${currentOwner ? ` from "${currentOwner}"` : ""}`;
}

/**
 * Report what applying one deployment's plan asks to confirm, in the order the text plan lists it.
 * @param confirmations - What applying the deployment's plan asks to confirm
 * @returns One report per resource the confirmations cover
 */
function deploymentConfirmationReports(
  confirmations: DeploymentConfirmations,
): ConfirmationReport[] {
  const reports: Record<
    Exclude<keyof DeploymentConfirmations, "deployment">,
    ConfirmationReport[]
  > = {
    checkpointRepairs: confirmations.checkpointRepairs.map(({ namespace, from, to }) => ({
      json: {
        type: "migrationCheckpointReset",
        resourceType: "tailordb.service",
        name: namespace,
        from,
        to,
      },
      lines: [
        confirmationLine(
          resourceRef(MANAGED_RESOURCE_LABELS["tailordb.service"], namespace),
          `migration checkpoint reset ${formatMigrationNumber(from)} → ${formatMigrationNumber(to)}`,
        ),
      ],
    })),
    conflicts: confirmations.conflicts.map((conflict) => ({
      json: { type: "ownerConflict", ...ownerConflictEntry(conflict) },
      lines: [
        confirmationLine(
          resourceRef(conflict.resourceLabel, conflict.resourceName),
          `owned by "${conflict.currentOwner}"`,
        ),
      ],
    })),
    unmanaged: confirmations.unmanaged.map((resource) => ({
      json: unmanagedWarning(resource),
      lines: [
        confirmationLine(
          resourceRef(resource.resourceLabel, resource.resourceName),
          resource.managedBy === "workspace"
            ? "managed by a workspace config"
            : "not tracked by tailor",
        ),
      ],
    })),
    takeovers: confirmations.takeovers.flatMap((takeover) => {
      const nested = takeover.nestedDeletions ?? [];
      return [
        {
          json: {
            type: "takeover",
            ...takeoverEntry(takeover),
            ...(takeover.openExecutions && { openExecutions: takeover.openExecutions }),
          },
          lines: [
            confirmationLine(
              resourceRef(takeover.resourceLabel, takeover.resourceName),
              takeoverOutcome(takeover),
            ),
            ...nested.map(
              (deletion) => `    - ${resourceRef(deletion.resourceLabel, deletion.resourceName)}`,
            ),
          ],
        },
        ...nested.map((deletion) => ({ json: deletionConfirmation(deletion), lines: [] })),
      ];
    }),
    deletions: confirmations.deletions.map((deletion) => ({
      json: deletionConfirmation(deletion),
      lines: [
        confirmationLine(
          resourceRef(deletion.resourceLabel, deletion.resourceName),
          deletion.action === "delete"
            ? `deleted${openExecutionsNote(deletion.openExecutions)}`
            : "deleted and recreated",
        ),
      ],
    })),
  };
  return Object.values(reports).flat();
}

function missingDependentAppWarning(entry: MissingDependentApp): MissingDependentAppWarning {
  const { resourceType, namespace, name, scope, appId, reason } = entry;
  return {
    type: "missingDependentApp",
    resourceType,
    namespace,
    name,
    ...(scope === "jobs" && { scope }),
    appId,
    reason,
  };
}

function missingDependentAppReport(entry: MissingDependentApp): ConfirmationReport {
  return {
    json: missingDependentAppWarning(entry),
    lines: [
      confirmationLine(
        styles.bold(entry.resource),
        `application id ${entry.appId} that depends on it is missing (${entry.reason})`,
      ),
    ],
  };
}

function confirmationSection(reports: ReadonlyArray<ConfirmationReport>): string[] {
  const lines = reports.flatMap((report) => report.lines);
  return lines.length > 0 ? [styles.bold("Confirmation required on apply:"), ...lines] : [];
}

/** The plans of a deploy, with the text `tailor deploy` prints for them. */
export interface DeploymentPlanTexts {
  plan: DeployPlan;
  /** Each deployment's plan as text; in a dry run it lists what applying it asks to confirm. */
  deploymentTexts: string[];
  /** In a dry run, what applying asks to confirm for the whole run, such as missing dependent applications. */
  runConfirmationText: string | undefined;
  dryRun: boolean;
}

/**
 * Build each deployment's plan and its text. A dry run's text also lists what applying the plans
 * would ask to confirm.
 * @param confirmations - Deployments to report, with what applying them asks to confirm
 * @param opts - Output options
 * @returns The plans of every deployment as one value, summed and concatenated in deployment order, and their text
 */
export function buildDeploymentPlans(
  confirmations: PendingConfirmations,
  opts?: DeploymentPlanOptions,
): DeploymentPlanTexts {
  const dryRun = opts?.dryRun ?? false;
  const deployments = confirmations.deployments.map((deploymentConfirmations) => {
    const confirmationReports = deploymentConfirmationReports(deploymentConfirmations);
    return {
      report: buildPlanReport(
        deploymentConfirmations.deployment,
        dryRun ? confirmationSection(confirmationReports) : [],
      ),
      confirmations: confirmationReports,
    };
  });
  const missingDependentApps = confirmations.missingDependentApps.map(missingDependentAppReport);
  const reports = deployments.map(({ report }) => report);
  const runConfirmations = dryRun ? confirmationSection(missingDependentApps) : [];

  return {
    plan: {
      summary: sumPlanSummaries(reports.map((report) => report.summary)),
      changes: reports.flatMap((report) => report.json.changes),
      warnings: [
        ...reports.flatMap((report) => report.json.warnings),
        ...confirmations.missingDependentApps.map(missingDependentAppWarning),
      ],
      conflicts: reports.flatMap((report) => report.json.conflicts),
      ...(reports.some((report) => report.json.takeovers) && {
        takeovers: reports.flatMap((report) => report.json.takeovers ?? []),
      }),
      confirmations: [
        ...deployments.flatMap((deployment) => deployment.confirmations),
        ...missingDependentApps,
      ].map((report) => report.json),
      notes: reports.flatMap((report) => report.json.notes),
      ...(reports.some((report) => report.json.kept) && {
        kept: reports.flatMap((report) => report.json.kept ?? []),
      }),
      ...(reports.some((report) => report.json.inProgressMigrations) && {
        inProgressMigrations: reports.flatMap((report) => report.json.inProgressMigrations ?? []),
      }),
      ...(opts?.pendingDeployedHooks?.length
        ? { pendingDeployedHooks: opts.pendingDeployedHooks }
        : {}),
    },
    deploymentTexts: reports.map((report) => report.lines.join("\n")),
    runConfirmationText: runConfirmations.length > 0 ? runConfirmations.join("\n") : undefined,
    dryRun,
  };
}

/**
 * Print the plans' text: to stdout in a dry run, to stderr when applying. JSON dry-run mode prints
 * nothing, since the caller prints the plan itself.
 * @param texts - The plans and their text
 */
export function printDeploymentPlanTexts(texts: DeploymentPlanTexts): void {
  if (logger.jsonMode && texts.dryRun) return;
  for (const text of texts.deploymentTexts) {
    if (texts.dryRun) logger.out(text);
    else logger.log(text);
  }
  if (texts.runConfirmationText !== undefined) logger.out(texts.runConfirmationText);
}
