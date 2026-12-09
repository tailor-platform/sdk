import { CLIError } from "#/cli/errors/errors";
import { formatMigrationNumber } from "#/cli/tailordb/migrate/migration-number";
import { publishEventsOption } from "#/cli/tailordb/publish-events";
import { styles, logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import type { MigrationCheckpointRepair } from "#/cli/tailordb/migrate/types";
import type { DependencyScope } from "./label";
import type { ManagedResourceType } from "./managed-resource-type";

export interface OwnerConflict {
  resourceType: ManagedResourceType;
  resourceLabel: string;
  resourceName: string;
  currentOwner: string;
}

export interface UnmanagedResource {
  resourceType: ManagedResourceType;
  resourceLabel: string;
  resourceName: string;
  /** Set when a workspace config manages the resource. */
  managedBy?: "workspace";
}

/** A resource an application deployed, which a workspace config takes over or deletes. */
export interface WorkspaceTakeover extends UnmanagedResource {
  /** `update` for a resource the config has, `delete` for one it no longer has. */
  action: "update" | "delete";
  /** Name of the application that deployed it, when it records one. */
  currentOwner?: string | undefined;
  /** Id of the application config that deployed it, when it records one. */
  currentAppId?: string | undefined;
}

/** Whether a confirmation prompts, is accepted by `--yes`, or is only reported by `--dry-run`. */
export type ConfirmMode = "prompt" | "yes" | "dry-run";

/** A yes/no confirmation that `--yes` accepts and `--dry-run` skips. */
interface Confirmation {
  /** Question asked when the run prompts. */
  question: string;
  /** What the command goes on to do, reported in place of the question under `--yes`. */
  proceeding: string;
  /** Raised when the answer is no. */
  cancelled: ConfirmationCancelled;
}

const DEFAULT_CANCEL_SUGGESTIONS = {
  DEPLOY_CANCELLED:
    "Run again and confirm, or skip the confirmation with --yes (CLI) or { yes: true } (deploy()).",
  REMOVE_CANCELLED: "Run the command again and confirm, or pass --yes to skip the confirmation.",
} as const;

/** The error a declined {@link Confirmation} raises. */
interface ConfirmationCancelled {
  code: keyof typeof DEFAULT_CANCEL_SUGGESTIONS;
  /** What was left undone. */
  message: string;
  /** How to go ahead instead; defaults to confirming or passing `--yes` on the next run. */
  suggestion?: string | undefined;
}

/**
 * Ask a confirmation, report its acceptance under `--yes`, or skip it under `--dry-run`.
 * @param mode - Whether to prompt, auto-confirm, or only report
 * @param confirmation - The question, the `--yes` report, and the error a no raises
 * @returns Promise that resolves when the command may go on
 */
export async function confirmOrCancel(
  mode: ConfirmMode,
  confirmation: Confirmation,
): Promise<void> {
  if (mode === "dry-run") return;
  if (mode === "yes") {
    logger.success(`${confirmation.proceeding} (--yes flag specified)...`, { mode: "plain" });
    return;
  }
  const confirmed = await prompt.confirm({ message: confirmation.question, default: false });
  if (!confirmed) {
    const { code, message, suggestion } = confirmation.cancelled;
    throw CLIError({
      code,
      message,
      suggestion: suggestion ?? DEFAULT_CANCEL_SUGGESTIONS[code],
    });
  }
}

export async function confirmMigrationCheckpointRepairs(
  repairs: ReadonlyArray<MigrationCheckpointRepair>,
  mode: ConfirmMode,
): Promise<void> {
  if (repairs.length === 0) return;

  logger.warn(
    "TailorDB migration checkpoints and history IDs need to be updated before this deployment:",
  );
  for (const repair of repairs.toSorted((a, b) => a.namespace.localeCompare(b.namespace))) {
    logger.log(`  ${repair.namespace}:`);
    logger.log(
      `    Checkpoint: ${formatMigrationNumber(repair.from)} → ${formatMigrationNumber(repair.to)}`,
    );
    logger.log(
      `    Migration history ID: ${repair.fromHistoryId ?? "<unset>"} → ${repair.toHistoryId}`,
    );
  }
  logger.log("  The checkpoint reset itself changes only metadata.");
  logger.log("  This deployment may still apply pending schema or data migrations afterward.");

  await confirmOrCancel(mode, {
    question:
      "Reset these migration checkpoints, align their history IDs, and continue with the deployment?",
    proceeding: "Resetting these migration checkpoints",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled: migration checkpoint reset was not confirmed.",
    },
  });
}

/**
 * Confirm reassignment of resources when owner conflicts are detected.
 * Splits into three scenarios, each with its own prompt because the
 * user-facing meaning is different: the resource carries the same sdk-name and
 * an sdk-app-id the config does not match, either because the config now holds
 * a different id (regeneration) or because it holds none at all; or the
 * resource carries a different sdk-name (name mismatch).
 * @param conflicts - Detected owner conflicts
 * @param appName - Target application name
 * @param mode - Whether to prompt, auto-confirm, or only report
 * @param appId - Target application id, when the config resolves to one
 * @returns Promise that resolves when confirmation completes
 */
export async function confirmOwnerConflict(
  conflicts: OwnerConflict[],
  appName: string,
  mode: ConfirmMode,
  appId?: string,
): Promise<void> {
  if (conflicts.length === 0) return;

  // Same sdk-name as the target app -> the resources carry an id this config
  // does not: either a new one replaced it, or the config has none at all.
  const idMismatches = conflicts.filter((c) => c.currentOwner === appName);
  const nameMismatches = conflicts.filter((c) => c.currentOwner !== appName);

  if (idMismatches.length > 0) {
    await (appId
      ? confirmIdRegeneration(idMismatches, appName, mode)
      : confirmMissingConfigId(idMismatches, appName, mode));
  }
  if (nameMismatches.length > 0) {
    await confirmNameMismatch(nameMismatches, appName, mode);
  }
}

async function confirmIdRegeneration(
  conflicts: OwnerConflict[],
  appName: string,
  mode: ConfirmMode,
): Promise<void> {
  logIdMismatch(`Application id was regenerated for "${appName}":`, conflicts);

  await confirmOrCancel(mode, {
    question: `Re-tag these resources with the new id for "${appName}"?\n${styles.dim("(The app id recorded for this config was removed since the previous deploy, so a new one was generated)")}`,
    proceeding: "Re-tagging resources with the new id",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled. Resources remain tagged with the previous id.",
    },
  });
}

function logIdMismatch(heading: string, conflicts: OwnerConflict[]): void {
  logger.warn(heading);
  logger.log("  These resources are tagged with an id from an earlier deploy.");
  logger.newline();
  logger.log(`  ${styles.info("Resources")}:`);
  for (const c of conflicts) {
    logger.log(`    • ${styles.bold(c.resourceLabel)} ${styles.info(`"${c.resourceName}"`)}`);
  }
}

async function confirmMissingConfigId(
  conflicts: OwnerConflict[],
  appName: string,
  mode: ConfirmMode,
): Promise<void> {
  logIdMismatch(`No application id resolved for "${appName}":`, conflicts);

  await confirmOrCancel(mode, {
    question: `Drop that id and manage these resources by name for "${appName}"?\n${styles.dim("(the config resolves without an 'id', so ownership falls back to the application name)")}`,
    proceeding: "Managing these resources by name",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled. Resources remain tagged with their current id.",
      suggestion:
        "Restore the app id for this config (in .github/tailor.lock, or the config's 'id') to keep owning them by id, or run again and confirm to own them by name.",
    },
  });
}

async function confirmNameMismatch(
  conflicts: OwnerConflict[],
  appName: string,
  mode: ConfirmMode,
): Promise<void> {
  const currentOwners = [...new Set(conflicts.map((c) => c.currentOwner))];

  logger.warn("Application name mismatch detected:");

  logger.log(
    `  ${styles.warning("Current application(s)")}: ${currentOwners.map((o) => styles.bold(`"${o}"`)).join(", ")}`,
  );
  logger.log(`  ${styles.success("New application")}:        ${styles.bold(`"${appName}"`)}`);
  logger.newline();
  logger.log(`  ${styles.info("Resources")}:`);
  for (const c of conflicts) {
    logger.log(`    • ${styles.bold(c.resourceLabel)} ${styles.info(`"${c.resourceName}"`)}`);
  }

  await confirmOrCancel(mode, {
    question:
      currentOwners.length === 1
        ? `Update these resources to be managed by "${appName}"?\n${styles.dim("(Common when renaming your application)")}`
        : `Update these resources to be managed by "${appName}"?`,
    proceeding: "Updating resources",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled. Resources remain managed by their current applications.",
    },
  });
}

/** A resource a workspace config takes over or deletes, with what deleting it deletes too. */
export interface TakeoverConfirmation extends WorkspaceTakeover {
  /** Whether deleting the resource itself needs confirmation, as for any important deletion. */
  losesData?: boolean | undefined;
  /** Deletions inside the deleted resource that need confirmation on their own. */
  nestedDeletions?: ReadonlyArray<ImportantResourceDeletion> | undefined;
}

/**
 * Confirm moving resources that applications deployed under the workspace config's management:
 * taking over the ones the config has and deleting the ones it no longer has.
 * @param takeovers - Resources to take over or delete, with what each delete deletes too
 * @param mode - Whether to prompt, auto-confirm, or only report
 * @returns Promise that resolves when confirmation completes
 */
export async function confirmWorkspaceTakeover(
  takeovers: ReadonlyArray<TakeoverConfirmation>,
  mode: ConfirmMode,
): Promise<void> {
  if (takeovers.length === 0) return;

  const describe = (takeover: WorkspaceTakeover) =>
    `    • ${styles.bold(takeover.resourceLabel)} ${styles.info(`"${takeover.resourceName}"`)}${
      takeover.currentOwner ? styles.dim(` (application "${takeover.currentOwner}")`) : ""
    }`;
  const updates = takeovers.filter((takeover) => takeover.action === "update");
  const deletes = takeovers.filter((takeover) => takeover.action === "delete");

  logger.warn("Resources deployed by an application config were found:");
  if (updates.length > 0) {
    logger.log(`  ${styles.info("Taken over by this workspace config")}:`);
    for (const takeover of updates) logger.log(describe(takeover));
  }
  if (deletes.length > 0) {
    logger.log(`  ${styles.error("Deleted, since this workspace config does not have them")}:`);
    for (const takeover of deletes) {
      logger.log(describe(takeover));
      for (const nested of takeover.nestedDeletions ?? []) {
        logger.log(
          `        - ${styles.bold(nested.resourceLabel)} ${styles.error(`"${nested.resourceName}"`)}`,
        );
      }
    }
  }
  if (deletes.some((takeover) => takeover.losesData || takeover.nestedDeletions?.length)) {
    logger.newline();
    logger.log(styles.warning(DATA_LOSS_WARNING));
  }

  await confirmOrCancel(mode, {
    question:
      deletes.length > 0
        ? "Take over these resources and delete the ones listed as deleted?"
        : "Move these resources under this workspace config's management?",
    proceeding:
      deletes.length > 0
        ? "Taking over these resources and deleting the ones listed as deleted"
        : "Moving these resources under this workspace config",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled: the workspace config did not take over these resources.",
    },
  });
}

/**
 * Confirm allowing tailor to manage previously unmanaged resources.
 * @param resources - Unmanaged resources
 * @param appName - Target application name, or undefined for a workspace config
 * @param mode - Whether to prompt, auto-confirm, or only report
 * @returns Promise that resolves when confirmation completes
 */
export async function confirmUnmanagedResources(
  resources: UnmanagedResource[],
  appName: string | undefined,
  mode: ConfirmMode,
): Promise<void> {
  if (resources.length === 0) return;

  const listResources = (listed: readonly UnmanagedResource[]) => {
    logger.log(`  ${styles.info("Resources")}:`);
    for (const r of listed) {
      logger.log(`    • ${styles.bold(r.resourceLabel)} ${styles.info(`"${r.resourceName}"`)}`);
    }
    logger.newline();
  };
  const workspaceManaged = resources.filter((r) => r.managedBy === "workspace");
  const untracked = resources.filter((r) => r.managedBy !== "workspace");
  if (workspaceManaged.length > 0) {
    logger.warn("Resources managed by a workspace config were found:");
    listResources(workspaceManaged);
    logger.log(
      `  Continuing moves them to ${managerOf(appName)}, and the workspace config's next deploy asks to take them back.`,
    );
    logger.log("  To stop moving them back and forth, deploy them from one config only.");
  }
  if (untracked.length > 0) {
    logger.warn("Existing resources not tracked by tailor were found:");
    listResources(untracked);
    logger.log("  These resources may have been created by older SDK versions, Terraform, or CUE.");
    logger.log("  To continue, confirm that tailor should manage them.");
    logger.log(
      "  If they are managed by another tool (e.g., Terraform), cancel and manage them there instead.",
    );
  }

  await confirmOrCancel(mode, {
    question: `Allow tailor to manage these resources for ${managerOf(appName)}?`,
    proceeding: `Adding to ${managerOf(appName)}`,
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled. Resources were left as they are.",
    },
  });
}

function managerOf(appName: string | undefined): string {
  return appName === undefined ? "this workspace config" : `"${appName}"`;
}

export interface ImportantResourceDeletion {
  resourceType: ManagedResourceType;
  resourceLabel: string;
  resourceName: string;
  /** The service namespace the resource is in, when it is in one. */
  parent?: { resourceType: ManagedResourceType; resourceName: string } | undefined;
}

const DATA_LOSS_WARNING = "  Deleting these resources will permanently remove all associated data.";

/**
 * Confirm deletion of important resources.
 * @param resources - Resources scheduled for deletion
 * @param mode - Whether to prompt, auto-confirm, or only report
 * @returns Promise that resolves when confirmation completes
 */
export async function confirmImportantResourceDeletion(
  resources: ImportantResourceDeletion[],
  mode: ConfirmMode,
): Promise<void> {
  if (resources.length === 0) return;

  logger.warn("The following resources will be deleted:");

  logger.log(`  ${styles.info("Resources")}:`);
  for (const r of resources) {
    logger.log(`    • ${styles.bold(r.resourceLabel)} ${styles.error(`"${r.resourceName}"`)}`);
  }
  logger.newline();
  logger.log(styles.warning(DATA_LOSS_WARNING));

  await confirmOrCancel(mode, {
    question: "Are you sure you want to delete these resources?",
    proceeding: "Deleting resources",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled. Resources will not be deleted.",
    },
  });
}

/** An application recorded as needing to take part in this deploy, but absent. */
export interface MissingDependentApp {
  /**
   * The resource whose value is applied differently without the dependent, named
   * as messages name it, e.g. `TailorDB table "Order"`. Records live on the
   * resource, so this identifies one of those rather than an application.
   */
  resource: string;
  /** Kind of the resource carrying the records. */
  resourceType: ManagedResourceType;
  /** Namespace of the resource, for kinds whose names are only unique within one. */
  namespace?: string | undefined;
  /** Name of the resource carrying the records. */
  name: string;
  /** Which of the resource's values the records concern. */
  scope: DependencyScope;
  /** Stable id of the absent application. */
  appId: string;
  /** Why it has to take part in the same deploy. */
  reason: string;
}

/**
 * Confirm continuing without an application recorded as a dependency.
 *
 * A previous deploy recorded that another config's executors make this config's
 * resources publish events. Applying this config alone resolves those flags from
 * a smaller set of executors, which turns publishing off.
 * @param missing - Recorded dependencies absent from this deploy
 * @param mode - Whether to prompt, auto-confirm, or only report
 * @returns Promise that resolves when the deploy may continue
 */
export async function confirmMissingDependentApps(
  missing: MissingDependentApp[],
  mode: ConfirmMode,
): Promise<void> {
  if (missing.length === 0) return;

  logger.warn("Applications recorded as depending on this deploy are missing:");
  for (const entry of missing) {
    logger.log(
      `    • application id ${styles.info(entry.appId)} depends on ${styles.bold(entry.resource)} (${entry.reason})`,
    );
  }
  logger.newline();
  logger.log("  Applying without them turns off event publishing on the resources above:");
  logger.log("  nothing in this deploy subscribes to them, so the value resolves to false.");
  const optionNames = [
    ...new Set(missing.map((entry) => publishEventsOption(entry.resourceType))),
  ].join(" or ");
  logger.log(`  To keep it, add their configs to --config, or set ${optionNames} on`);
  logger.log("  the resources above.");

  await confirmOrCancel(mode, {
    question: "Continue without them?",
    proceeding: "Continuing without them, which turns publishing off",
    cancelled: {
      code: "DEPLOY_CANCELLED",
      message: "Apply cancelled: applications recorded as depending on this deploy are missing.",
      suggestion: `Add the missing configs to --config, or set ${optionNames} explicitly on the resources that should keep publishing.`,
    },
  });
}
