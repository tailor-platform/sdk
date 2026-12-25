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

function classifyInProgressRecord(state: NamespaceMigrationRecords) {
  if (state.inProgressInvalid) return "unreadable";
  if (state.inProgress === null) return "none";
  if (state.number !== null && state.inProgress.number <= state.number) return "covered";
  return state.inProgress.number === (state.number ?? 0) + 1 ? "next" : "detached";
}

/**
 * Read a namespace's migration records into what every migration command decides from.
 *
 * What the records cannot tell — the migration history, the tables themselves, and whether
 * `migrate.ts` still exports `steps` — is left to each command.
 * @param state - Checkpoint, in-progress, maintenance mode, and cleanup records of the namespace
 * @returns `record` classifies the in-progress record: `next` for the migration after the
 *   checkpoint, `covered` for a leftover one, `detached` for any other number. `settled` says that
 *   no migration is in progress. `maintenanceWay` is what releases a maintenance mode record.
 */
export function decideMigrationRecovery(state: NamespaceMigrationRecords) {
  const checkpoint = state.number ?? 0;
  const record = classifyInProgressRecord(state);
  const settled = record === "none" || record === "covered";
  const takesDeploy = settled || (record === "next" && state.inProgress?.kind === "steps");
  const maintenanceRecorded = state.maintenanceModeCheckpoint === checkpoint;
  const cleanupPending = state.cleanupCheckpoint === checkpoint;

  const maintenanceWay = () => {
    if (!settled || state.maintenanceModeCheckpoint === null) return "none";
    if (cleanupPending) return "deploy";
    if (maintenanceRecorded) return "resolve";
    return record === "none" ? "deployOrSync" : "deploy";
  };

  return {
    record,
    settled,
    takesDeploy,
    maintenanceRecorded,
    cleanupPending,
    maintenanceWay: maintenanceWay(),
  } as const;
}
