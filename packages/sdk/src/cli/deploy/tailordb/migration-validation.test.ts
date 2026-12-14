import { describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { logMigrationPlanNotices, type ValidateAndDetectResult } from "./migration-validation";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";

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
  test("returns a warning for the tables an earlier deploy left to delete and for ignored steps", async () => {
    using _logger = silenceLogger("warn");
    const pending = {
      namespace: "main-db",
      number: 3,
      scriptForm: { kind: "main", ignoredSteps: true },
      diff: {},
    } as PendingMigration;

    const { warnings } = await collectWarnings(() =>
      logMigrationPlanNotices(
        validated({
          unfinishedRemovals: new Map([
            ["main-db", { migrationNumber: 2, tableNames: ["Order", "Invoice"] }],
          ]),
          pendingMigrations: [pending],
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
      {
        type: "migrationStepsIgnored",
        message:
          "Migration main-db/0003: migrate.ts exports `steps` next to `main` (or an `export *` that may provide it), so `main` runs and `steps` is ignored. Remove the export you do not use.",
        context: { namespace: "main-db", migrationNumber: 3 },
      },
    ]);
    expect(vi.mocked(logger.warn).mock.calls).toEqual(warnings.map(({ message }) => [message]));
  });
});
