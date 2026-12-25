import type { RemoteMigrationState } from "#/cli/tailordb/migrate/remote-state";

export type MigrationRecords = {
  checkpoint?: number | null;
  record?: number | "unreadable";
  kind?: "main" | "steps";
  maintenance?: number;
  cleanup?: number;
};

/**
 * Build the migration state of a namespace, at checkpoint 0002 unless given another one.
 * @param records - The records the namespace holds
 * @returns The state
 */
export function remoteMigrationState(records: MigrationRecords): RemoteMigrationState {
  const { checkpoint = 2, record, kind = "steps", maintenance, cleanup } = records;
  return {
    metadataExists: true,
    number: checkpoint,
    historyId: null,
    historyIdInvalid: false,
    inProgress: typeof record === "number" ? { number: record, kind } : null,
    inProgressInvalid: record === "unreadable",
    maintenanceModeCheckpoint: maintenance ?? null,
    cleanupCheckpoint: cleanup ?? null,
  };
}
