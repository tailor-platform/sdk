import { describe, expect, test, vi, aroundEach } from "vitest";
import { createMigrationProgressRenderer } from "./migration-presenter";
import type * as LoggerModule from "#/cli/ui/logger";
import type { TailorDBMigrationProgressEvent } from "../progress-events";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>();
  return { ...actual, logger, styles: { ...actual.styles, bold: (s: string) => `**${s}**` } };
});

const output = vi.hoisted(() => [] as unknown[][]);
const spinnerMock = vi.hoisted(() => {
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      output.push([`spinner.${method}`, ...args]);
      return spinnerMock;
    };
  const spinnerMock = {
    text: "",
    start: record("start"),
    stop: record("stop"),
    succeed: record("succeed"),
    fail: record("fail"),
  };
  return spinnerMock;
});
vi.mock("#/cli/ui/spinner", () => ({
  spinner: () => ({
    ...spinnerMock,
    start: (text: string) => {
      spinnerMock.text = text;
      return spinnerMock.start(text);
    },
  }),
}));

const LOGGER_METHODS = ["info", "success", "warn", "error", "log", "newline", "debug"] as const;

aroundEach(async (runTest) => {
  output.length = 0;
  spinnerMock.text = "";
  const verbose = logger.verbose;
  for (const method of LOGGER_METHODS) {
    vi.mocked(logger[method]).mockImplementation((...args: unknown[]) => {
      output.push([method, ...args]);
    });
  }
  try {
    await runTest();
  } finally {
    logger.verbose = verbose;
  }
});

const migration = { namespace: "tailordb", migrationNumber: 1 };

function render(...events: TailorDBMigrationProgressEvent[]): void {
  const renderer = createMigrationProgressRenderer();
  for (const event of events) renderer(event);
}

describe("createMigrationProgressRenderer", () => {
  test("shows in the spinner what the run is doing and for how long", () => {
    const renderer = createMigrationProgressRenderer();
    const texts: string[] = [];
    renderer({ type: "migrationStarted", ...migration });
    texts.push(spinnerMock.text);
    for (const update of [
      { phase: "waitingToStart", phaseElapsedMs: 0 },
      { phase: "waitingToStart", phaseElapsedMs: 12_000 },
      { phase: "running", phaseElapsedMs: 0 },
      { phase: "running", phaseElapsedMs: 5_000 },
      { phase: "waitingOrRunning", phaseElapsedMs: 0 },
      { phase: "running", phaseElapsedMs: 5_000, steps: { completed: 0, total: 1 } },
    ] as const) {
      renderer({ type: "migrationRunUpdated", ...migration, ...update });
      texts.push(spinnerMock.text);
    }

    expect(output).toEqual([["spinner.start", "Executing migration tailordb/0001..."]]);
    expect(texts).toEqual([
      "Executing migration tailordb/0001...",
      "Waiting for a job of migration tailordb/0001 to start (0.0s)...",
      "Waiting for a job of migration tailordb/0001 to start (12s)...",
      "Running migration tailordb/0001 (0.0s)...",
      "Running migration tailordb/0001 (5.0s)...",
      "Executing migration tailordb/0001 (0.0s)...",
      "Running migration tailordb/0001 (0/1 steps completed, 5.0s)...",
    ]);
  });

  test("pauses the spinner to report that the script started running", () => {
    render(
      { type: "migrationStarted", ...migration },
      { type: "migrationScriptStarted", ...migration, waitedMs: 60_000 },
    );

    expect(output.slice(1)).toEqual([
      ["spinner.stop"],
      [
        "info",
        "Migration tailordb/0001 started running after waiting 1m00s for its job to start.",
        { mode: "stream" },
      ],
      ["spinner.start"],
    ]);
  });

  test("shows what to do about a notice below the notice itself, with the spinner paused", () => {
    render(
      { type: "migrationStarted", ...migration },
      {
        type: "migrationNotice",
        ...migration,
        level: "warn",
        message: "every step runs again",
        suggestion: "skip them with --migration-skip-steps",
      },
      { type: "migrationNotice", ...migration, level: "info", message: "Resuming migration" },
    );

    expect(output.slice(1)).toEqual([
      ["spinner.stop"],
      ["warn", "every step runs again"],
      ["log", "skip them with --migration-skip-steps"],
      ["spinner.start"],
      ["spinner.stop"],
      ["info", "Resuming migration"],
      ["spinner.start"],
    ]);
  });

  test.each([
    {
      run: "a run seen waiting and running",
      timing: { startObserved: true, waitedMs: 60_000, ranMs: 9_000, unobservedMs: 0 },
      outcome:
        "Migration tailordb/0001 completed successfully (waiting to start 1m00s, running 9.0s)",
    },
    {
      run: "a run whose script was never seen starting",
      timing: { startObserved: false, waitedMs: 0, ranMs: 0, unobservedMs: 4_000 },
      outcome: "Migration tailordb/0001 completed successfully (waiting to start or running 4.0s)",
    },
    {
      run: "a run with stretches it could not observe",
      timing: { startObserved: true, waitedMs: 4_000, ranMs: 3_000, unobservedMs: 12_000 },
      outcome:
        "Migration tailordb/0001 completed successfully (waiting to start 4.0s, running 3.0s, waiting to start or running 12s)",
    },
    {
      run: "a run with no recorded time",
      timing: { startObserved: false, waitedMs: 0, ranMs: 0, unobservedMs: 0 },
      outcome: "Migration tailordb/0001 completed successfully",
    },
  ])("stops the spinner when the run ends and reports $run", ({ timing, outcome }) => {
    render(
      { type: "migrationStarted", ...migration },
      { type: "migrationRunEnded", ...migration },
      {
        type: "migrationSucceeded",
        ...migration,
        reusedEarlierRun: false,
        ...timing,
        logs: "",
      },
    );

    expect(output.slice(1)).toEqual([["spinner.stop"], ["spinner.succeed", outcome]]);
  });

  test.each([
    {
      run: "a run of this deploy",
      reusedEarlierRun: false,
      outcome: "Migration tailordb/0001 completed successfully",
      heading: "Logs:",
    },
    {
      run: "a reused earlier run",
      reusedEarlierRun: true,
      outcome:
        "Steps of migration tailordb/0001 completed in an earlier run and were not run again",
      heading: "Logs from the earlier run:",
    },
  ])("reports $run with its logs", ({ reusedEarlierRun, outcome, heading }) => {
    render(
      { type: "migrationStarted", ...migration },
      { type: "migrationRunEnded", ...migration },
      {
        type: "migrationSucceeded",
        ...migration,
        reusedEarlierRun,
        startObserved: false,
        waitedMs: 0,
        ranMs: 0,
        unobservedMs: 0,
        logs: "[backfill] done",
      },
    );

    expect(output.slice(2)).toEqual([
      ["spinner.succeed", outcome],
      ["log", `${heading}\n[backfill] done`],
    ]);
  });

  test("leaves out logs that are only whitespace", () => {
    render(
      { type: "migrationStarted", ...migration },
      { type: "migrationRunEnded", ...migration },
      {
        type: "migrationSucceeded",
        ...migration,
        reusedEarlierRun: false,
        startObserved: false,
        waitedMs: 0,
        ranMs: 0,
        unobservedMs: 0,
        logs: " \n",
      },
    );

    expect(output.slice(2)).toEqual([
      ["spinner.succeed", "Migration tailordb/0001 completed successfully"],
    ]);
  });

  test.each([
    {
      event: { type: "migrationFailed", startRefused: false },
      outcome: "Migration tailordb/0001 failed",
    },
    {
      event: { type: "migrationFailed", startRefused: true },
      outcome: "Migration tailordb/0001 did not start",
    },
    {
      event: { type: "migrationOutcomeUnknown" },
      outcome: "Could not confirm the outcome of migration tailordb/0001",
    },
  ] as const)("reports a $event.type migration as '$outcome'", ({ event, outcome }) => {
    render(
      { type: "migrationStarted", ...migration },
      { type: "migrationRunEnded", ...migration },
      { ...event, ...migration },
    );

    expect(output.slice(1)).toEqual([["spinner.stop"], ["spinner.fail", outcome]]);
  });

  test("prints a failed script's logs after the failure", () => {
    render(
      { type: "migrationStarted", ...migration },
      { type: "migrationRunEnded", ...migration },
      { type: "migrationFailed", ...migration, startRefused: false, logs: "[backfill] boom" },
    );

    expect(output.slice(2)).toEqual([
      ["spinner.fail", "Migration tailordb/0001 failed"],
      ["error", "Logs:\n[backfill] boom"],
    ]);
  });

  describe("what the run is doing in detail", () => {
    const events: TailorDBMigrationProgressEvent[] = [
      { type: "migrationStarted", ...migration },
      {
        type: "migrationRunStatusChanged",
        ...migration,
        executionStatus: "RUNNING",
        jobs: [{ name: "job", status: "RUNNING" }],
      },
      { type: "migrationRunStatusChanged", ...migration, executionStatus: "PENDING", jobs: [] },
      { type: "migrationRunStatusUnknown", ...migration },
      { type: "migrationRunStartUnobserved", ...migration },
    ];

    test("logs under --verbose, with the spinner paused", () => {
      logger.verbose = true;

      render(...events);

      expect(output.slice(1)).toEqual([
        ["spinner.stop"],
        ["debug", "Migration tailordb/0001: workflow execution RUNNING, jobs job=RUNNING."],
        ["spinner.start"],
        ["spinner.stop"],
        ["debug", "Migration tailordb/0001: workflow execution PENDING, no jobs yet."],
        ["spinner.start"],
        ["spinner.stop"],
        ["debug", "Migration tailordb/0001: could not tell whether its script is running."],
        ["spinner.start"],
        ["spinner.stop"],
        [
          "debug",
          "Could not observe when migration tailordb/0001 started running, so its run is not split into waiting and running.",
        ],
        ["spinner.start"],
      ]);
    });

    test("shows nothing without --verbose", () => {
      logger.verbose = false;

      render(...events);

      expect(output.slice(1)).toEqual([]);
    });
  });

  test.each<{ event: TailorDBMigrationProgressEvent; lines: unknown[][] }>([
    {
      event: { type: "migrationInterrupted", ...migration },
      lines: [
        [
          "info",
          "An earlier deploy left the pre-migration schema or maintenance mode of migration tailordb/0001 in place without recording it as in progress; this deploy runs it again from the start.",
        ],
      ],
    },
    {
      event: {
        type: "migrationScriptSkipAcknowledged",
        ...migration,
        acknowledgedAt: "2026-07-22T00:00:00.000Z",
        reason: "no data yet",
      },
      lines: [
        [
          "info",
          "Migration tailordb/0001 runs without a script (skip acknowledged at 2026-07-22T00:00:00.000Z: no data yet)",
        ],
      ],
    },
    {
      event: {
        type: "pendingMigrationsFound",
        migrations: [
          { ...migration, hasScript: false },
          { namespace: "tailordb", migrationNumber: 2, hasScript: true },
          { namespace: "other", migrationNumber: 1, hasScript: false },
        ],
      },
      lines: [
        ["newline"],
        ["info", "3 pending migration(s) will be applied:"],
        [
          "info",
          "  • 2 schema change(s) (applied automatically with schema deployment)",
          { mode: "plain" },
        ],
        [
          "info",
          "  • 1 data migration(s) (requires migration script execution)",
          { mode: "plain" },
        ],
      ],
    },
    {
      event: {
        type: "pendingMigrationsFound",
        migrations: [{ ...migration, hasScript: true }],
      },
      lines: [
        ["newline"],
        ["info", "1 pending migration(s) will be applied:"],
        [
          "info",
          "  • 1 data migration(s) (requires migration script execution)",
          { mode: "plain" },
        ],
      ],
    },
    {
      event: {
        type: "migrationCheckpointReset",
        namespace: "tailordb",
        previousMigrationNumber: 3,
      },
      lines: [["info", "Migration checkpoint for namespace tailordb reset: 0003 → 0000."]],
    },
    {
      event: {
        type: "migrationLabelReconciled",
        namespace: "tailordb",
        migrationNumber: 3,
        previousMigrationNumber: 2,
      },
      lines: [["info", "Migration label for namespace tailordb reconciled: 0002 → 0003."]],
    },
    {
      event: {
        type: "migrationLabelReconciled",
        namespace: "tailordb",
        migrationNumber: 3,
        previousMigrationNumber: null,
      },
      lines: [["info", "Migration label for namespace tailordb reconciled: <unset> → 0003."]],
    },
    {
      event: { type: "migrationLabelReconciled", namespace: "tailordb", migrationNumber: 0 },
      lines: [["info", "Migration label for namespace tailordb reconciled to 0000."]],
    },
    {
      event: { type: "dataMigrationsStarted", count: 2 },
      lines: [["info", "Executing 2 data migration(s)..."], ["newline"]],
    },
    {
      event: {
        type: "migrationMachineUserSelected",
        namespace: "tailordb",
        authNamespace: "auth",
        machineUser: "migrator",
      },
      lines: [["info", "Using machine user: **migrator** of auth 'auth' for namespace 'tailordb'"]],
    },
    {
      event: { type: "dataMigrationsCompleted", count: 2 },
      lines: [["newline"], ["success", "All data migrations completed successfully."]],
    },
    {
      event: {
        type: "localDefinitionsApplied",
        namespace: "test-ns",
        migrationNumber: 1,
        tableNames: ["Post", "User"],
      },
      lines: [
        [
          "info",
          "Applied local definitions that migration test-ns/0001 does not include, after the pending migrations: Post, User.",
        ],
      ],
    },
    {
      event: {
        type: "maintenanceModeEnded",
        report: {
          namespaces: ["test-ns"],
          maintenanceMs: 76_000,
          phases: {
            restrict: 0,
            preMigration: 0,
            jobSetup: 2_000,
            waitingToStart: 60_000,
            running: 9_000,
            waitingOrRunning: 0,
            jobCleanup: 1_000,
            postMigration: 4_000,
            remainingDeploy: 0,
            restore: 0,
          },
          migrations: [],
        },
      },
      lines: [
        [
          "info",
          "Tables of namespace test-ns were in maintenance mode for 1m16s (job setup 2.0s, " +
            "waiting to start 1m00s, running 9.0s, job cleanup 1.0s, post-migration 4.0s).",
        ],
      ],
    },
  ])("prints $event.type", ({ event, lines }) => {
    render(event);

    expect(output).toEqual(lines);
  });
});
