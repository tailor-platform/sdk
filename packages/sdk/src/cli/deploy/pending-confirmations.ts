import { deploymentPlanResults, type PlannedDeployment } from "./apply-phases";
import { sourcePath } from "./deployment-target";
import {
  collectImportantResourceDeletions,
  collectOwnerConflicts,
  collectTakeovers,
  collectUnmanagedResources,
} from "./managed-resources";
import type { MigrationCheckpointRepair } from "#/cli/tailordb/migrate/types";
import type {
  ImportantResourceDeletion,
  MissingDependentApp,
  OwnerConflict,
  TakeoverConfirmation,
  UnmanagedResource,
  WorkspaceTakeover,
} from "./confirm";

/** What applying one config's plan asks to confirm. */
export type DeploymentConfirmations = {
  deployment: PlannedDeployment;
  checkpointRepairs: MigrationCheckpointRepair[];
  conflicts: OwnerConflict[];
  unmanaged: UnmanagedResource[];
  /** Resources a workspace config takes over or deletes, with what each delete deletes too. */
  takeovers: TakeoverConfirmation[];
  /** Deletions and replacements that no takeover covers. */
  deletions: ImportantResourceDeletion[];
};

/** What applying the plans asks to confirm, which a dry run reports instead. */
export type PendingConfirmations = {
  deployments: DeploymentConfirmations[];
  /** Applications recorded as dependencies but absent from this deploy. */
  missingDependentApps: MissingDependentApp[];
};

export type CollectPendingConfirmationsParams = {
  deployments: ReadonlyArray<PlannedDeployment>;
  /** Applications recorded as dependencies but absent from this deploy. */
  missingDependentApps?: MissingDependentApp[] | undefined;
  /** Deployments already confirmed in this run; what they ask about is not asked again. */
  confirmedDeployments?: ReadonlyArray<PlannedDeployment> | undefined;
};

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
      const own = importantDeletions.find((deletion) => deletionKey(deletion) === key);
      return {
        ...takeover,
        losesData: own !== undefined,
        openExecutions: own?.openExecutions,
        nestedDeletions: importantDeletions.filter(
          (deletion) => deletion.parent && deletionKey(deletion.parent) === key,
        ),
      };
    }),
    remaining: importantDeletions.filter((deletion) => !covered(deletion)),
  };
}

/**
 * Collect what applying the plans asks to confirm.
 * @param params - Plans to apply, and what this run already confirmed
 * @returns The confirmations of each plan, and the run's missing dependent applications
 */
export function collectPendingConfirmations(
  params: CollectPendingConfirmationsParams,
): PendingConfirmations {
  const { deployments, missingDependentApps = [], confirmedDeployments = [] } = params;
  const confirmed = new Set(
    confirmedDeployments.flatMap((deployment) =>
      Object.values(collectConfirmations(deployment))
        .flat()
        .map((item) => confirmationKey(deployment, item)),
    ),
  );
  return {
    deployments: deployments.map((deployment) => {
      const { importantDeletions, takeovers, ...rest } = collectConfirmations(
        deployment,
        confirmed,
      );
      const split = splitTakeoverDeletions(takeovers, importantDeletions);
      return { deployment, ...rest, takeovers: split.takeovers, deletions: split.remaining };
    }),
    missingDependentApps,
  };
}
