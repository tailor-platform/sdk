import { describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { withDeployProgress } from "../progress";
import { logMigrationPlanNotices, type ValidateAndDetectResult } from "./migration-validation";
import type { DeployProgressEvent } from "../progress-events";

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

  test.each([
    { nextDeploy: "rerun", level: "warn", suggestion: "Pass main-db/backfill." },
    { nextDeploy: "unknown", level: "warn", suggestion: undefined },
    { nextDeploy: "wait", level: "info", suggestion: undefined },
  ] as const)(
    "reports a migration in progress whose steps the next deploy answers with $nextDeploy as $level",
    ({ nextDeploy, level, suggestion }) => {
      const progress = vi.fn<(event: DeployProgressEvent) => void>();
      const said = { message: "What happens to the steps.", ...(suggestion && { suggestion }) };

      withDeployProgress(progress, () =>
        logMigrationPlanNotices(validated({}), [
          { namespace: "main-db", migrationNumber: 2, nextDeploy, ...said },
        ]),
      );

      expect(progress.mock.calls).toEqual([
        [{ type: "migrationNotice", namespace: "main-db", migrationNumber: 2, level, ...said }],
      ]);
    },
  );
});
