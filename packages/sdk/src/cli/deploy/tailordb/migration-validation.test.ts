import { describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { logMigrationPlanNotices, type ValidateAndDetectResult } from "./migration-validation";

function validated(overrides: Partial<ValidateAndDetectResult>): ValidateAndDetectResult {
  return {
    pendingMigrations: [],
    checkpointRepairs: [],
    namespacesWithMigrations: [],
    migrationFileState: {},
    migrationHistoryIds: {},
    checkpoints: new Map(),
    inProgressMigrations: {},
    staleInProgress: [],
    maintenanceModeCheckpoints: {},
    unfinishedRemovals: new Map(),
    interruptedMigrations: {},
    ...overrides,
  };
}

describe("logMigrationPlanNotices", () => {
  test("returns a warning naming every table an earlier deploy left to delete", async () => {
    using _logger = silenceLogger("warn");
    const { warnings } = await collectWarnings(() =>
      logMigrationPlanNotices(
        validated({
          unfinishedRemovals: new Map([
            ["main-db", { migrationNumber: 2, tableNames: ["Order", "Invoice"] }],
          ]),
        }),
      ),
    );

    expect(warnings).toEqual([
      {
        type: "migrationTablesLeftToDelete",
        message:
          "An earlier deploy committed migration main-db/0002 but did not delete the tables it removed: Order, Invoice. They will be deleted after confirmation.",
        context: { namespace: "main-db", migrationNumber: 2, tables: ["Order", "Invoice"] },
      },
    ]);
    expect(vi.mocked(logger.warn).mock.calls).toEqual(warnings.map(({ message }) => [message]));
  });
});
