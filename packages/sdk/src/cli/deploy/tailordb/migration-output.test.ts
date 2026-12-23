import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import * as path from "pathe";
import { expect, test, vi } from "vitest";
import { createMockMigrationDiff } from "#/cli/tailordb/migrate/test-helpers/migration-diff";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { withDeployProgress } from "../progress";
import { executeMigrations } from "./migration";
import {
  createMigrationProgressRenderer,
  isTailorDBMigrationProgressEvent,
} from "./migration-presenter";
import type { MigrationRunEvent } from "./migration-workflow";

vi.mock("#/cli/tailordb/migrate/bundler", () => ({
  bundleMigrationSteps: async () => ({ bundledCode: "// bundled steps" }),
}));
interface StepsRunOptions {
  notify: (level: "info" | "warn", message: string, suggestion?: string) => void;
  onRunEvent: (event: MigrationRunEvent) => void;
  onStepsCompleted: (completed: number, total: number) => void;
}

vi.mock("./migration-workflow", () => ({
  executeMigrationStepsAsWorkflow: async (options: StepsRunOptions) => {
    options.notify("info", "Migration tailordb/0001 is still running from an earlier deploy.");
    options.onRunEvent({ type: "waiting", at: 1_000 });
    options.onRunEvent({
      type: "polled",
      at: 2_000,
      execution: {
        status: WorkflowExecution_Status.RUNNING,
        jobExecutions: [
          {
            status: WorkflowJobExecution_Status.RUNNING,
            kind: { case: "jobFunction", value: { name: "job" } },
          },
        ],
      } as never,
    });
    options.onRunEvent({ type: "running", at: 3_000 });
    options.onStepsCompleted(1, 2);
    options.onRunEvent({ type: "unknown", at: 4_000 });
    options.notify("warn", "Every step runs again.", "Pass --migration-skip-steps.");
    options.onRunEvent({ type: "finished", at: 5_000, scriptStarted: true });
    return {
      success: true,
      logs: "[backfill] done",
      completedSteps: ["backfill", "recompute"],
      failedSteps: [],
      stepsMayHaveCommitted: true,
    };
  },
  migrationStepRunnerName: (name: string) => `${name}--step`,
  migrationWorkflowResourceName: (namespace: string, number: number) =>
    `tailordb-migration--${namespace}--${number}`,
}));

function runMigration(): Promise<void> {
  return executeMigrations(
    {
      client: mockOperatorClient({}),
      workspaceId: "test-workspace",
      invokerByNamespace: new Map([
        ["tailordb", { namespace: "auth", machineUserName: "migrator" }],
      ]),
      env: {},
      configPath: path.join(process.cwd(), "tailor.config.ts"),
      owner: { kind: "application", name: "test-app", id: "test-app-id" },
      maintenanceMode: true,
      migrationHistoryIds: {},
    },
    [
      {
        number: 1,
        scriptPath: "/path/0001/migrate.ts",
        hasScript: true,
        scriptForm: { kind: "steps", order: ["backfill", "recompute"] },
        diffPath: "/path/0001/diff.json",
        namespace: "tailordb",
        migrationsDir: "/path",
        diff: createMockMigrationDiff(),
      },
    ],
    new Map([["tailordb", { number: 0, historyId: null }]]),
    { tailordb: { number: 1, kind: "steps" } },
  );
}

test("runs a migration without printing anything unless a listener renders its progress", async () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  {
    using stdout = captureStdoutStream();
    using stderr = captureStderr();

    await runMigration();

    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  }

  using stderr = captureStderr();
  const render = createMigrationProgressRenderer();

  await withDeployProgress((event) => {
    if (isTailorDBMigrationProgressEvent(event)) render(event);
  }, runMigration);

  for (const line of [
    "Using machine user: migrator of auth 'auth' for namespace 'tailordb'",
    "- Executing migration tailordb/0001...",
    "Migration tailordb/0001 is still running from an earlier deploy.",
    "Migration tailordb/0001 started running after waiting 2.0s for its job to start.",
    "Every step runs again.",
    "Pass --migration-skip-steps.",
    "Migration tailordb/0001 completed successfully (waiting to start 2.0s, running 1.0s, waiting to start or running 1.0s)",
    "Logs:\n[backfill] done",
  ]) {
    expect(stderr.output).toContain(line);
  }
});
