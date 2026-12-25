import type { MigrationInProgress } from "./types";

/** What a namespace's labels record about its migrations. */
export interface NamespaceMigrationRecords {
  number: number | null;
  inProgress: MigrationInProgress | null;
  /** In-progress labels exist but cannot be read. */
  inProgressInvalid: boolean;
  /** Checkpoint whose tables a deploy left in maintenance mode after committing it. */
  maintenanceModeCheckpoint: number | null;
  /** Checkpoint whose migration's table deletions a deploy did not finish. */
  cleanupCheckpoint: number | null;
}

/**
 * Whether the in-progress record names a migration the checkpoint already
 * covers, so it no longer describes the namespace.
 * @param state - Checkpoint and in-progress record of the namespace
 * @returns True for a leftover record
 */
export function isStaleMigrationInProgress(
  state: Pick<NamespaceMigrationRecords, "number" | "inProgress">,
): boolean {
  return (
    state.inProgress !== null && state.number !== null && state.inProgress.number <= state.number
  );
}

/**
 * Classify the in-progress record of a namespace against its checkpoint.
 * @param state - Checkpoint and in-progress record of the namespace
 * @returns `next` for the migration after the checkpoint, `covered` for a leftover record,
 *   `detached` for any other number
 */
export function classifyInProgressRecord(
  state: Pick<NamespaceMigrationRecords, "number" | "inProgress" | "inProgressInvalid">,
) {
  if (state.inProgressInvalid) return "unreadable";
  if (state.inProgress === null) return "none";
  if (isStaleMigrationInProgress(state)) return "covered";
  return state.inProgress.number === (state.number ?? 0) + 1 ? "next" : "detached";
}

/**
 * Decide which migration commands a namespace's records let through, and which to suggest.
 *
 * What the records cannot tell — the migration history, the tables themselves, and whether
 * `migrate.ts` still exports `steps` — is left to each command.
 * @param state - Checkpoint, in-progress, maintenance mode, and cleanup records of the namespace
 * @returns Whether each command goes on, and the way out of each record
 */
export function decideMigrationRecovery(state: NamespaceMigrationRecords) {
  const checkpoint = state.number ?? 0;
  const record = classifyInProgressRecord(state);
  const settled = record === "none" || record === "covered";
  const takesDeploy = settled || (record === "next" && state.inProgress?.kind === "steps");
  const takesSync = record === "none";
  const recordedAt = state.maintenanceModeCheckpoint;
  const cleanupPending = state.cleanupCheckpoint === checkpoint;
  const takesMaintenance = settled && recordedAt === checkpoint && !cleanupPending;

  const maintenance = () => {
    if (record === "unreadable") return "unreadable";
    if (!settled) return "inProgress";
    if (recordedAt !== checkpoint) return "notRecorded";
    return cleanupPending ? "cleanupPending" : "accepted";
  };
  const recordWay = () => {
    if (record === "none") return "none";
    if (record === "covered") return "deploy";
    if (record === "next") return takesDeploy ? "resumeOrSettle" : "settle";
    return "restoreRecord";
  };
  const maintenanceWay = () => {
    if (!settled || recordedAt === null) return "none";
    if (takesMaintenance) return "resolve";
    return takesSync && recordedAt !== checkpoint && !cleanupPending ? "deployOrSync" : "deploy";
  };

  return {
    deploy: takesDeploy ? "accepted" : "refused",
    sync: takesSync ? "accepted" : "refused",
    settle: record === "next" ? "accepted" : settled ? "notInProgress" : record,
    maintenance: maintenance(),
    recordWay: recordWay(),
    maintenanceWay: maintenanceWay(),
  } as const;
}
