import { describe, expect, test, vi } from "vitest";
import { isCLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import { decideMigrationRecovery } from "#/cli/tailordb/migrate/recovery-decision";
import { remoteMigrationState } from "#/cli/tailordb/migrate/test-helpers/remote-migration-states";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { withDeployProgress } from "../progress";
import {
  checkMigrationInProgress,
  logMigrationPlanNotices,
  type ValidateAndDetectResult,
} from "./migration-validation";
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

describe("checkMigrationInProgress", () => {
  const records = [undefined, 1, 2, 3, 4, "unreadable"] as const;

  test.each(
    [null, 2].flatMap((checkpoint) =>
      records.flatMap((record) =>
        (["main", "steps"] as const).map((kind) => ({ checkpoint, record, kind })),
      ),
    ),
  )(
    "lets a deploy go on exactly when the recovery decision does, for checkpoint $checkpoint and a $kind record of $record",
    async ({ checkpoint, record, kind }) => {
      const state = remoteMigrationState({ checkpoint, record, kind });

      const outcome = await checkMigrationInProgress({
        client: mockOperatorClient({}),
        workspaceId: "ws-1",
        namespace: "main-db",
        state,
        next: { number: (checkpoint ?? 0) + 1, scriptForm: { kind: "steps", order: [] } },
        commandContext: {},
      }).then(
        () => "accepted",
        (error: unknown) => (isCLIError(error) ? "refused" : error),
      );

      expect(outcome).toBe(decideMigrationRecovery(state).deploy);
    },
  );
});

describe("checkMigrationInProgress on a record that does not follow the checkpoint", () => {
  test.each(["main", "steps"] as const)(
    "asks to restore the changed label instead of settling a %s record",
    async (kind) => {
      const check = checkMigrationInProgress({
        client: mockOperatorClient({}),
        workspaceId: "ws-1",
        namespace: "main-db",
        state: remoteMigrationState({ record: 5, kind }),
        next: { number: 3, scriptForm: { kind: "steps", order: [] } },
        commandContext: {},
      });

      await expect(check).rejects.toMatchObject({
        code: "MIGRATION_IN_PROGRESS_INVALID",
        message: "Migration main-db/0005 is in progress, but the checkpoint is 0002.",
        suggestion:
          "Run `tailor tailordb migration status --namespace main-db` to compare the checkpoint with the in-progress migration, and restore the changed label first.",
      });
    },
  );
});
