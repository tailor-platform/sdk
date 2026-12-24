import { CLIError, type CLIErrorNextAction, formatCommandHint } from "#/cli/errors/errors";
import { getOrNull, type OperatorClient } from "#/cli/platform/client";
import {
  formatNamespaceMigrationHint,
  migrationContextArgs,
  namespaceMigrationArgs,
  type MigrationCommandContext,
} from "./hints";
import { formatMigrationNumber } from "./migration-number";
import { decideMigrationRecovery, type NamespaceMigrationRecords } from "./recovery-decision";
import {
  MAINTENANCE_MODE_LABEL_KEY,
  MIGRATION_CLEANUP_LABEL_KEY,
  MIGRATION_EXECUTION_LABEL_KEY,
  MIGRATION_HISTORY_LABEL_KEY,
  MIGRATION_IN_PROGRESS_LABEL_KEY,
  MIGRATION_LABEL_KEY,
  parseExecutionLabel,
  parseInProgressLabel,
  parseMigrationHistoryId,
  parseMigrationLabelNumber,
  type InProgressMigration,
  type MigrationInProgress,
} from "./types";
import type { CLIErrorCode } from "#/cli/errors/codes";

export interface RemoteMigrationState extends NamespaceMigrationRecords {
  metadataExists: boolean;
  historyId: string | null;
  historyIdInvalid: boolean;
}

function parseInProgress(labels: Record<string, string>): {
  inProgress: MigrationInProgress | null;
  inProgressInvalid: boolean;
} {
  const migrationLabel = labels[MIGRATION_IN_PROGRESS_LABEL_KEY];
  const executionLabel = labels[MIGRATION_EXECUTION_LABEL_KEY];
  if (migrationLabel === undefined) {
    return { inProgress: null, inProgressInvalid: executionLabel !== undefined };
  }
  const parsed = parseInProgressLabel(migrationLabel);
  const executionId =
    executionLabel === undefined ? undefined : parseExecutionLabel(executionLabel);
  if (parsed === null || executionId === null) {
    return { inProgress: null, inProgressInvalid: true };
  }
  return {
    inProgress: {
      number: parsed.number,
      ...(executionId === undefined ? {} : { executionId }),
      kind: parsed.kind,
    },
    inProgressInvalid: false,
  };
}

/**
 * Fetch the namespace's migration checkpoint, history ID, and any migration
 * left in progress.
 * @param client - Operator client
 * @param trn - Namespace TRN
 * @returns Parsed migration state with invalid history labels kept distinct from missing labels
 */
export async function fetchRemoteMigrationState(
  client: OperatorClient,
  trn: string,
): Promise<RemoteMigrationState> {
  const metadata = await getOrNull(async () => {
    const { metadata } = await client.getMetadata({ trn });
    return metadata;
  });
  if (!metadata) {
    return {
      metadataExists: false,
      number: null,
      historyId: null,
      historyIdInvalid: false,
      inProgress: null,
      inProgressInvalid: false,
      maintenanceModeCheckpoint: null,
      cleanupCheckpoint: null,
    };
  }

  const migrationLabel = metadata.labels[MIGRATION_LABEL_KEY];
  const maintenanceModeLabel = metadata.labels[MAINTENANCE_MODE_LABEL_KEY];
  const cleanupLabel = metadata.labels[MIGRATION_CLEANUP_LABEL_KEY];
  const historyLabel = metadata.labels[MIGRATION_HISTORY_LABEL_KEY];
  const historyId = historyLabel ? parseMigrationHistoryId(historyLabel) : null;
  return {
    metadataExists: true,
    number: migrationLabel ? parseMigrationLabelNumber(migrationLabel) : null,
    historyId,
    historyIdInvalid: historyLabel !== undefined && historyId === null,
    ...parseInProgress(metadata.labels),
    maintenanceModeCheckpoint: maintenanceModeLabel
      ? parseMigrationLabelNumber(maintenanceModeLabel)
      : null,
    cleanupCheckpoint: cleanupLabel ? parseMigrationLabelNumber(cleanupLabel) : null,
  };
}

/** Checkpoint and history ID a deploy expects a namespace to have. */
export type ExpectedMigrationCheckpoint = {
  number: number | null;
  historyId: string | null;
};

/**
 * Whether the namespace still has the checkpoint and history ID a deploy expects.
 * @param remoteState - Remote migration state of the namespace
 * @param expectedCheckpoint - Checkpoint the deploy expects
 * @returns False when either changed, or the history label cannot be read
 */
export function isCheckpointStillOwned(
  remoteState: RemoteMigrationState,
  expectedCheckpoint: ExpectedMigrationCheckpoint,
): boolean {
  return (
    remoteState.number === expectedCheckpoint.number &&
    !remoteState.historyIdInvalid &&
    remoteState.historyId === expectedCheckpoint.historyId
  );
}

/**
 * Whether the namespace records the local migration history, or neither a checkpoint nor a
 * history ID yet.
 * @param state - Remote migration state of the namespace
 * @param localHistoryId - History ID of the local baseline, if it has one
 * @returns False when the namespace records another history, or a history label that cannot be read
 */
export function matchesLocalMigrationHistory(
  state: Pick<RemoteMigrationState, "number" | "historyId" | "historyIdInvalid">,
  localHistoryId: string | null,
): boolean {
  if (state.historyIdInvalid) return false;
  return (state.number === null && state.historyId === null) || state.historyId === localHistoryId;
}

/**
 * Format a namespace's migration history ID for a message, including a label that cannot be read.
 * @param state - Remote migration state of the namespace
 * @returns The history ID, `<invalid>`, or `<unset>`
 */
function describeMigrationHistoryId(
  state: Pick<RemoteMigrationState, "historyId" | "historyIdInvalid">,
): string {
  return state.historyIdInvalid ? "<invalid>" : (state.historyId ?? "<unset>");
}

type MigrationHistoryMismatch = {
  state: RemoteMigrationState;
  localHistoryId: string | null;
  namespace: string;
  code: CLIErrorCode;
  suggestion: string;
};

/**
 * Build the error that refuses a command run from a checkout of another migration history.
 * @param params - Remote state, local history ID, and the refusing command's code and suggestion
 * @returns The error
 */
export function migrationHistoryMismatchError(params: MigrationHistoryMismatch): CLIError {
  const { state, localHistoryId, namespace, code, suggestion } = params;
  return CLIError({
    code,
    message: `The migration history of namespace "${namespace}" on the workspace does not match the local migration history.`,
    details: `The workspace records migration history ID ${describeMigrationHistoryId(state)}; the local migration history has ${localHistoryId ?? "<unset>"}.`,
    suggestion,
    context: {
      namespace,
      remoteHistoryId: state.historyId,
      remoteHistoryIdInvalid: state.historyIdInvalid,
      localHistoryId,
    },
  });
}

type MigrationHistoryWrite = Omit<MigrationHistoryMismatch, "suggestion"> & { force: boolean };

/**
 * Refuse a command that writes the local migration history over a namespace recording another
 * one, unless `--force` asks for the overwrite.
 * @param params - Remote state, local history ID, the refusing command's code, and `--force`
 * @returns The warning naming what `--force` overwrites, when it overwrites another history
 */
export function assertLocalMigrationHistory(params: MigrationHistoryWrite): string | undefined {
  const { force, ...mismatch } = params;
  const { state, localHistoryId } = mismatch;
  if (matchesLocalMigrationHistory(state, localHistoryId)) return undefined;
  if (!force) {
    throw migrationHistoryMismatchError({
      ...mismatch,
      suggestion:
        "Run the command from a checkout of the migration history that was deployed to the workspace, or pass --force to replace it with the local migration history.",
    });
  }
  return `Overwriting the migration history ID ${describeMigrationHistoryId(state)} with ${localHistoryId ?? "<unset>"} (--force).`;
}

/**
 * Format a checkpoint for a message, including a namespace without one.
 * @param number - Checkpoint, if any
 * @returns The formatted number, or `<unset>`
 */
export function describeMigrationCheckpoint(number: number | null | undefined): string {
  return number == null ? "<unset>" : formatMigrationNumber(number);
}

/** How `migration resolve` settles a migration left in progress. */
export type MigrationResolution = "rollback" | "complete";

/**
 * Arguments of the `tailor` command that settles a namespace's migration left in progress.
 * @param resolution - How to settle it
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 * @returns Command arguments
 */
export function migrationResolveArgs(
  resolution: MigrationResolution,
  namespace: string,
  context: MigrationCommandContext,
): string[] {
  return namespaceMigrationArgs({
    ...context,
    subcommand: ["resolve", `--${resolution}`],
    namespace,
  });
}

/**
 * Render the command that settles a namespace's migration left in progress, for an error suggestion.
 * @param resolution - How to settle it
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 * @returns The command, as rendered by `formatCommandHint`
 */
export function formatMigrationResolveHint(
  resolution: MigrationResolution,
  namespace: string,
  context: MigrationCommandContext,
): string {
  return formatCommandHint({
    command: "tailor",
    args: migrationResolveArgs(resolution, namespace, context),
  });
}

/**
 * Describe how to settle a `main` run whose outcome an earlier deploy did not settle.
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 * @returns Both commands, each with the outcome it applies to
 */
export function describeMainRunSettlement(
  namespace: string,
  context: MigrationCommandContext,
): string {
  return (
    `Settle it with ${formatMigrationResolveHint("complete", namespace, context)} if its run succeeded, ` +
    `or with ${formatMigrationResolveHint("rollback", namespace, context)} otherwise; ` +
    "the command shows the outcome of the run before it changes anything."
  );
}

/** When completed steps run again on resuming a migration, as a clause without a final period. */
export const COMPLETED_STEPS_ON_RESUME =
  "steps that already completed do not run again unless you add, remove, or rename a step, change the order the steps run in, or the earlier run was canceled or is no longer available";

/** Which completed steps to skip when every step runs again, as a sentence. */
export const SKIP_ONLY_UNREPEATABLE_STEPS =
  "Skip only the steps that must not run twice: a skipped step does not process rows written since it completed.";

/** A command that continues or settles a migration left in progress, and what it does. */
export type InProgressMigrationAction = CLIErrorNextAction & {
  action: "resume" | MigrationResolution;
  description: string;
};

type InProgressMigrationActionsParams = MigrationCommandContext & {
  state: RemoteMigrationState;
  namespace: string;
  /** What the next deploy does with the steps, when it was read. */
  nextDeploy?: InProgressMigration["nextDeploy"] | undefined;
};

/**
 * List the commands that continue or settle the migration a namespace records as in progress:
 * a deploy resumes one whose steps partly committed, and `migration resolve` rolls it back or
 * completes it.
 * @param params - Migration state, namespace, and the invocation context to keep in each command
 * @returns The commands, or none when no migration is in progress or the record does not follow
 *   the checkpoint, which both commands refuse
 */
export function inProgressMigrationActions(
  params: InProgressMigrationActionsParams,
): InProgressMigrationAction[] {
  const { state, namespace, nextDeploy, ...context } = params;
  const record = state.inProgress;
  const { recordWay } = decideMigrationRecovery(state);
  if (!record || (recordWay !== "settle" && recordWay !== "resumeOrSettle")) return [];
  const label = formatMigrationNumber(record.number);
  const previousLabel = formatMigrationNumber(record.number - 1);
  const settleAction = (resolution: MigrationResolution, description: string) => ({
    action: resolution,
    description,
    command: "tailor",
    args: migrationResolveArgs(resolution, namespace, context),
  });
  if (recordWay === "settle") {
    return [
      settleAction(
        "complete",
        `applies the schema of migration ${label} without running its script again; use it when the run succeeded`,
      ),
      settleAction(
        "rollback",
        `returns to the schema of migration ${previousLabel}, and the next deploy runs its script again; use it when the run did not succeed`,
      ),
    ];
  }
  return [
    {
      action: "resume",
      description: nextDeploy === "rerun" ? "runs every step again" : COMPLETED_STEPS_ON_RESUME,
      command: "tailor",
      args: ["deploy", ...migrationContextArgs(context)],
    },
    settleAction(
      "rollback",
      `returns to the schema of migration ${previousLabel}, and the next deploy runs every step again`,
    ),
    settleAction(
      "complete",
      `applies the schema of migration ${label} without running its script again`,
    ),
  ];
}

const IN_PROGRESS_ACTION_LABELS: Record<InProgressMigrationAction["action"], string> = {
  resume: "Resume",
  rollback: "Roll back",
  complete: "Complete",
};

/**
 * Format a command that continues or settles a migration left in progress as one line.
 * @param action - The command and what it does
 * @returns The line
 */
export function formatInProgressMigrationAction(action: InProgressMigrationAction): string {
  return `${IN_PROGRESS_ACTION_LABELS[action.action]}: ${formatCommandHint(action)} (${action.description})`;
}

/** How a maintenance mode record is removed, and the command that does it. */
export type MaintenanceModeRelease = CLIErrorNextAction & {
  via: "resolve" | "deploy";
  /** For `deploy`: the command to run when the deploy stops because the tables are still restricted. */
  fallback?: CLIErrorNextAction | undefined;
};

function deployAction(context: MigrationCommandContext): CLIErrorNextAction {
  return { command: "tailor", args: ["deploy", ...migrationContextArgs(context)] };
}

function syncToCheckpointAction(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): CLIErrorNextAction {
  return {
    command: "tailor",
    args: namespaceMigrationArgs({
      ...context,
      subcommand: ["sync", formatMigrationNumber(state.number ?? 0)],
      namespace,
    }),
  };
}

/**
 * A deploy as the release of a maintenance mode record.
 * @param context - Config and workspace selection of the current run
 * @returns The deploy
 */
export function deployMaintenanceModeRelease(
  context: MigrationCommandContext,
): MaintenanceModeRelease {
  return { via: "deploy", ...deployAction(context) };
}

/**
 * The command that removes the maintenance mode record a deploy left in place: `migration resolve
 * --maintenance` when the record names the current checkpoint, which also takes the tables out of
 * maintenance mode, and `deploy` when it names another checkpoint or the committed migration's
 * removed tables are not deleted yet, since a deploy removes the record and finishes the deletion.
 * @param state - Remote migration state of the namespace
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 * @returns The command, or undefined when no record remains or a migration is in progress
 */
export function maintenanceModeReleaseAction(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): MaintenanceModeRelease | undefined {
  switch (decideMigrationRecovery(state).maintenanceWay) {
    case "none":
      return undefined;
    case "deploy":
      return deployMaintenanceModeRelease(context);
    case "resolve":
      return {
        via: "resolve",
        command: "tailor",
        args: namespaceMigrationArgs({
          ...context,
          subcommand: ["resolve", "--maintenance"],
          namespace,
        }),
      };
    case "deployOrSync":
      return {
        ...deployMaintenanceModeRelease(context),
        fallback: syncToCheckpointAction(state, namespace, context),
      };
  }
}

/**
 * Refuse a command that moves the checkpoint while a deploy's maintenance mode record remains,
 * since the record would then name a checkpoint the namespace no longer has.
 * @param state - Remote migration state of the namespace
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 */
export function assertNoMaintenanceModeRecord(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): void {
  if (state.maintenanceModeCheckpoint === null) return;
  const release = maintenanceModeReleaseAction(state, namespace, context);
  const suggestion = (() => {
    if (release === undefined) return "Settle the migration in progress first.";
    if (release.via === "resolve") {
      return `Take the tables out of maintenance mode first with ${formatCommandHint(release)}.`;
    }
    if (release.fallback === undefined) {
      return `A table that the committed migration removes is not deleted yet, which a deploy finishes: run ${formatCommandHint(release)}.`;
    }
    return (
      `The record names a checkpoint other than the current one, which a deploy removes: run ${formatCommandHint(release)}. ` +
      `If the deploy stops with MIGRATION_REMOTE_DRIFT because the tables are still restricted, run ${formatCommandHint(release.fallback)} instead, which also removes the record.`
    );
  })();
  throw CLIError({
    code: "MIGRATION_MAINTENANCE_MODE_RECORDED",
    message: `Namespace "${namespace}" records tables a deploy left in maintenance mode at checkpoint ${describeMigrationCheckpoint(state.maintenanceModeCheckpoint)}.`,
    suggestion,
  });
}

/**
 * Describe how to get a namespace out of the in-progress record it holds.
 * @param state - Remote migration state of the namespace
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 * @returns The suggestion
 */
export function describeInProgressWayOut(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): string {
  const actions = inProgressMigrationActions({ ...context, state, namespace });
  if (actions.length > 0) {
    return [
      "Continue or settle the migration first with one of these commands:",
      ...actions.map((action) => `- ${formatInProgressMigrationAction(action)}`),
    ].join("\n");
  }
  if (decideMigrationRecovery(state).recordWay === "deployOrSync") {
    return (
      `Run ${formatCommandHint(deployAction(context))} first, which removes the record. ` +
      `If the deploy stops with MIGRATION_REMOTE_DRIFT, run ${formatCommandHint(syncToCheckpointAction(state, namespace, context))} instead, which also removes the record.`
    );
  }
  if (state.inProgressInvalid) {
    return "The namespace metadata was edited outside the SDK. Restore the in-progress labels it recorded first.";
  }
  const status = formatNamespaceMigrationHint({ ...context, subcommand: ["status"], namespace });
  return `Run ${status} to compare the checkpoint with the in-progress migration, and restore the changed label first.`;
}

function describeInProgressRecord(
  state: RemoteMigrationState,
  namespace: string,
  isLeftover: boolean,
): string {
  if (!state.inProgress) {
    return `Namespace "${namespace}" records a partially applied migration that cannot be read.`;
  }
  const number = formatMigrationNumber(state.inProgress.number);
  if (isLeftover) {
    return `Namespace "${namespace}" still holds the in-progress record of migration ${number}, which its checkpoint ${describeMigrationCheckpoint(state.number)} already covers.`;
  }
  return state.inProgress.kind === "main"
    ? `The outcome of the run of migration ${namespace}/${number} that an earlier deploy started is not settled.`
    : `Migration ${namespace}/${number} is partially applied by an earlier deploy.`;
}

function migrationInProgressError(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): CLIError {
  const isLeftover = decideMigrationRecovery(state).recordWay === "deployOrSync";
  return CLIError({
    code: "MIGRATION_IN_PROGRESS",
    message: describeInProgressRecord(state, namespace, isLeftover),
    suggestion: describeInProgressWayOut(state, namespace, context),
  });
}

/**
 * Refuse a command that reads or renumbers the migration history while the namespace holds an
 * in-progress record, even one its checkpoint already covers: after a re-baseline resets the
 * checkpoint, such a record would name a migration that is still to run.
 * @param state - Remote migration state of the namespace
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 */
export function assertNoMigrationInProgress(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): void {
  if (decideMigrationRecovery(state).rebaseline === "accepted") return;
  throw migrationInProgressError(state, namespace, context);
}

/**
 * Refuse to sync over a migration that is partially applied or whose run is unsettled, which only
 * a deploy or `migration resolve` can finish consistently.
 * @param state - Remote migration state of the namespace
 * @param namespace - TailorDB namespace
 * @param context - Config and workspace selection of the current run
 */
export function assertSyncable(
  state: RemoteMigrationState,
  namespace: string,
  context: MigrationCommandContext,
): void {
  if (decideMigrationRecovery(state).sync === "accepted") return;
  throw migrationInProgressError(state, namespace, context);
}
