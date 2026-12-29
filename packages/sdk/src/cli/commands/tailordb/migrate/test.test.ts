import * as fs from "node:fs";
import * as path from "node:path";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, errorSuggestion } from "#/cli/errors/errors";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { runCliCommand } from "#/cli/test-helpers/run-cli-command";
import { logger } from "#/cli/ui/logger";
import {
  runMigrationTest,
  testCommand,
  type MigrationTestDependencies,
  type PreparedMigrationTest,
} from "./test";
import { enumValueInUseError, requiredFieldNullValuesError } from "./test-helpers/platform-errors";
import type * as TestRuntime from "#/cli/tailordb/migrate/test-runtime";

const mocks = vi.hoisted(() => ({ dependencies: undefined as unknown }));

vi.mock("#/cli/tailordb/migrate/test-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof TestRuntime>()),
  createMigrationTestDependencies: () => mocks.dependencies,
}));

const deps = fakeCliDeps();

const prepared: PreparedMigrationTest = {
  sourceWorkspaceId: "11111111-1111-4111-8111-111111111111",
  sourceApplicationName: "migration-app",
  temporaryWorkspace: {
    name: "migration-test-20260805-120000",
    region: "asia-northeast",
    organizationId: "22222222-2222-4222-8222-222222222222",
    folderId: "33333333-3333-4333-8333-333333333333",
  },
  baselines: new Map(),
  targetSnapshots: new Map(),
  baselineSnapshots: new Map(),
  pendingNamespaces: ["tailordb"],
  assertion: { namespace: "tailordb", invoker: { namespace: "auth", machineUserName: "admin" } },
};

function createDependencies(events: string[]): MigrationTestDependencies {
  return {
    prepare: vi.fn(async () => {
      events.push("prepare");
      return prepared;
    }),
    createWorkspace: vi.fn(async () => {
      events.push("create");
      return {
        id: "44444444-4444-4444-8444-444444444444",
        name: "migration-test",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      };
    }),
    recordWorkspaceExpiry: vi.fn(async () => {
      events.push("expiry");
    }),
    lockTarget: vi.fn(async (_targetWorkspaceId, run) => {
      events.push("lock");
      await run().finally(() => events.push("unlock"));
    }),
    deployBaseline: vi.fn(async () => {
      events.push("baseline");
    }),
    seedData: vi.fn(async () => {
      events.push("seed");
    }),
    cloneData: vi.fn(async () => {
      events.push("clone");
    }),
    deployMigrations: vi.fn(async () => {
      events.push("migrate");
    }),
    runAssertion: vi.fn(async () => {
      events.push("assert");
    }),
    deleteWorkspace: vi.fn(async () => {
      events.push("delete");
    }),
  };
}

describe("tailordb migration test", () => {
  test("creates, seeds, migrates, asserts, and deletes a temporary workspace in order", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    const result = await runMigrationTest(
      {
        data: "seed",
        assertionPath: "./assert-migration.ts",
      },
      dependencies,
    );

    expect(dependencies.runAssertion).toHaveBeenCalledWith({
      prepared,
      targetWorkspaceId: "44444444-4444-4444-8444-444444444444",
      assertionPath: "./assert-migration.ts",
      assertion: prepared.assertion,
    });
    expect(events).toEqual([
      "prepare",
      "create",
      "expiry",
      "lock",
      "baseline",
      "seed",
      "migrate",
      "assert",
      "unlock",
      "delete",
    ]);
    expect(dependencies.lockTarget).toHaveBeenCalledWith(
      "44444444-4444-4444-8444-444444444444",
      expect.any(Function),
    );
    expect(result).toEqual({
      success: true,
      workspaceId: "44444444-4444-4444-8444-444444444444",
      workspaceName: "migration-test",
      temporary: true,
      deleted: true,
      data: "seed",
      pendingNamespaces: ["tailordb"],
      assertion: "passed",
    });
  });

  test("clones source data instead of loading seed fixtures", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await runMigrationTest({ data: "clone" }, dependencies);

    expect(events).toEqual([
      "prepare",
      "create",
      "expiry",
      "lock",
      "baseline",
      "clone",
      "migrate",
      "unlock",
      "delete",
    ]);
    expect(dependencies.cloneData).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceWorkspaceId: prepared.sourceWorkspaceId,
        targetWorkspaceId: "44444444-4444-4444-8444-444444444444",
        applicationName: "migration-app",
      }),
    );
    expect(dependencies.seedData).not.toHaveBeenCalled();
  });

  test("runs the pending migration scripts as the given machine user", async () => {
    const dependencies = createDependencies([]);

    await runMigrationTest({ data: "clone", machineUser: "admin" }, dependencies);

    expect(dependencies.deployMigrations).toHaveBeenCalledWith(
      expect.objectContaining({ machineUser: "admin" }),
    );
  });

  test("rejects an empty --machine-user before preparing or creating a workspace", async () => {
    const dependencies = createDependencies([]);
    mocks.dependencies = dependencies;

    const result = await runCommand(testCommand, ["--machine-user", ""]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ message: expect.stringContaining("machine-user:") });
    expect(dependencies.prepare).not.toHaveBeenCalled();
    expect(dependencies.createWorkspace).not.toHaveBeenCalled();
  });

  test("passes the clone timeout to the clone step, up to the longest a timer can count", async () => {
    const dependencies = createDependencies([]);

    await runMigrationTest({ data: "clone", cloneTimeout: 2_147_483_647 }, dependencies);

    expect(dependencies.cloneData).toHaveBeenCalledWith(
      expect.objectContaining({ cloneTimeout: 2_147_483_647 }),
    );
  });

  test("rejects a clone timeout a timer cannot count before creating a workspace", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await expect(
      runMigrationTest({ data: "clone", cloneTimeout: 2_147_483_648 }, dependencies),
    ).rejects.toMatchObject({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--clone-timeout must not exceed 2147483647 ms (about 24 days).",
      suggestion: "Use a shorter --clone-timeout.",
      command: "tailordb migration test",
    });

    expect(events).toEqual([]);
  });

  test("converts --clone-timeout to milliseconds for the clone step", async () => {
    const dependencies = createDependencies([]);
    mocks.dependencies = dependencies;

    const result = await runCommand(testCommand, ["--data", "clone", "--clone-timeout", "10m"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(dependencies.cloneData).toHaveBeenCalledWith(
      expect.objectContaining({ cloneTimeout: 600_000 }),
    );
  });

  test("waits for the target's deploy lock as long as --lock-wait-timeout says", async () => {
    const dependencies = createDependencies([]);
    mocks.dependencies = dependencies;

    const result = await runCommand(testCommand, ["--lock-wait-timeout", "5m"], { deps });

    expect(result.success).toBe(true);
    expect(dependencies.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ lockWaitTimeout: 300_000 }),
    );
  });

  test("rejects an excessive --keep-ttl before creating a workspace", async () => {
    const dependencies = createDependencies([]);
    mocks.dependencies = dependencies;

    const result = await runCommand(testCommand, [
      "--data",
      "seed",
      "--keep",
      "--keep-ttl",
      "50000000d",
    ]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("TTL must be less than 50,000,000 days");
    expect(dependencies.createWorkspace).not.toHaveBeenCalled();
  });

  describe("organization and folder from an --env-file", () => {
    const organizationId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
    const folderId = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";

    beforeEach(() => {
      vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", undefined);
      vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    test.each([
      { ids: [organizationId, folderId], expected: { organizationId, folderId } },
      { ids: ["", ""], expected: { organizationId: undefined, folderId: undefined } },
    ])("passes the IDs $ids loaded by --env-file to the preparation step", async (row) => {
      using tmp = tempDir("migration-test-env-");
      const directory = tmp.dir;
      const envFile = path.join(directory, "location.env");
      const [organization, folder] = row.ids;
      fs.writeFileSync(
        envFile,
        `TAILOR_PLATFORM_ORGANIZATION_ID=${organization}\nTAILOR_PLATFORM_FOLDER_ID=${folder}\n`,
      );
      const dependencies = createDependencies([]);
      mocks.dependencies = dependencies;

      const result = await runCliCommand(testCommand, ["--env-file", envFile], { deps });

      expect(result.success).toBe(true);
      expect(dependencies.prepare).toHaveBeenCalledWith(expect.objectContaining(row.expected));
    });

    test.each(["not-a-uuid", ""])("rejects --organization-id %j", async (value) => {
      const dependencies = createDependencies([]);
      mocks.dependencies = dependencies;

      const result = await runCliCommand(testCommand, ["--organization-id", value], { deps });

      expect(result.success).toBe(false);
      expect(dependencies.prepare).not.toHaveBeenCalled();
    });
  });

  test("rejects a clone timeout with seed data before creating a workspace", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await expect(
      runMigrationTest({ data: "seed", cloneTimeout: 600_000 }, dependencies),
    ).rejects.toMatchObject({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--clone-timeout was given without --data clone.",
      suggestion: "Pass --data clone, or remove --clone-timeout.",
    });

    expect(events).toEqual([]);
  });

  test("rejects a cross-region designated clone target before baseline deployment", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    const targetWorkspaceId = "55555555-5555-4555-8555-555555555555";
    vi.mocked(dependencies.prepare).mockImplementationOnce(async () => {
      events.push("prepare");
      return {
        ...prepared,
        designatedTarget: { id: targetWorkspaceId, region: "us-west" },
      };
    });

    await expect(
      runMigrationTest({ data: "clone", targetWorkspaceId, yes: true }, dependencies),
    ).rejects.toThrow(/same region/i);

    expect(events).toEqual(["prepare"]);
    expect(dependencies.deployBaseline).not.toHaveBeenCalled();
  });

  test("requires explicit acknowledgment for a designated target and never deletes it", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    const targetWorkspaceId = "55555555-5555-4555-8555-555555555555";

    await expect(
      runMigrationTest({ data: "seed", targetWorkspaceId }, dependencies),
    ).rejects.toThrow(/--yes/);
    expect(events).toEqual([]);

    const result = await runMigrationTest(
      { data: "seed", targetWorkspaceId, yes: true },
      dependencies,
    );

    expect(events).toEqual(["prepare", "lock", "baseline", "seed", "migrate", "unlock"]);
    expect(dependencies.createWorkspace).not.toHaveBeenCalled();
    expect(dependencies.deleteWorkspace).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      workspaceId: targetWorkspaceId,
      temporary: false,
      deleted: false,
    });
  });

  test("rejects the source workspace as a designated target regardless of UUID casing", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await expect(
      runMigrationTest(
        {
          data: "seed",
          targetWorkspaceId: prepared.sourceWorkspaceId.toUpperCase(),
          yes: true,
        },
        dependencies,
      ),
    ).rejects.toThrow(/target workspace must differ from the source workspace/i);

    expect(events).toEqual(["prepare"]);
    expect(dependencies.deployBaseline).not.toHaveBeenCalled();
  });

  test("stops before creating a workspace when preparation fails", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    vi.mocked(dependencies.prepare).mockImplementationOnce(async () => {
      events.push("prepare");
      throw new Error("preparation failed");
    });

    await expect(
      runMigrationTest({ data: "seed", assertionPath: "./assert.ts" }, dependencies),
    ).rejects.toThrow("preparation failed");

    expect(events).toEqual(["prepare"]);
    expect(dependencies.createWorkspace).not.toHaveBeenCalled();
  });

  test("rejects an assertion namespace without an assertion script", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await expect(
      runMigrationTest({ data: "seed", assertionNamespace: "tailordb" }, dependencies),
    ).rejects.toThrow(/--assert.*--assert-namespace/);

    expect(events).toEqual([]);
    expect(dependencies.createWorkspace).not.toHaveBeenCalled();
  });

  test("keeps an automatically-created workspace when --keep is passed", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    const result = await runMigrationTest({ data: "seed", keep: true }, dependencies);

    expect(events).toEqual(["prepare", "create", "lock", "baseline", "seed", "migrate", "unlock"]);
    expect(dependencies.deleteWorkspace).not.toHaveBeenCalled();
    expect(result).toMatchObject({ temporary: true, deleted: false });
    expect(result).not.toHaveProperty("assertion");
  });

  test("keeps an automatically-created workspace on failure when --keep is passed", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(new Error("migration failed"));

    await expect(runMigrationTest({ data: "seed", keep: true }, dependencies)).rejects.toThrow(
      "migration failed",
    );

    expect(dependencies.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("records an expiry on a kept workspace right after creating it", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await runMigrationTest({ data: "seed", keep: true, keepTtl: "24h" }, dependencies);

    expect(events.slice(0, 3)).toEqual(["prepare", "create", "expiry"]);
    expect(dependencies.recordWorkspaceExpiry).toHaveBeenCalledWith(
      "44444444-4444-4444-8444-444444444444",
      "24h",
      new Date("2026-01-01T00:00:00Z"),
    );
    expect(dependencies.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("does not record an expiry on a kept workspace unless --keep-ttl is passed", async () => {
    const dependencies = createDependencies([]);

    await runMigrationTest({ data: "seed", keep: true }, dependencies);

    expect(dependencies.recordWorkspaceExpiry).not.toHaveBeenCalled();
  });

  test("records a 24h expiry on a temporary workspace before any deployment starts", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await runMigrationTest({ data: "seed" }, dependencies);

    expect(events.slice(0, 4)).toEqual(["prepare", "create", "expiry", "lock"]);
    expect(dependencies.recordWorkspaceExpiry).toHaveBeenCalledWith(
      "44444444-4444-4444-8444-444444444444",
      "24h",
      new Date("2026-01-01T00:00:00Z"),
    );
  });

  test("does not record an expiry on a designated target workspace", async () => {
    const dependencies = createDependencies([]);

    await runMigrationTest(
      { data: "seed", targetWorkspaceId: "55555555-5555-4555-8555-555555555555", yes: true },
      dependencies,
    );

    expect(dependencies.recordWorkspaceExpiry).not.toHaveBeenCalled();
  });

  test("still deletes the temporary workspace when the default expiry could not be recorded", async () => {
    const dependencies = createDependencies([]);
    vi.mocked(dependencies.recordWorkspaceExpiry).mockRejectedValue(
      new Error("label write failed"),
    );

    const result = await runMigrationTest({ data: "seed" }, dependencies);

    expect(result.deleted).toBe(true);
    expect(dependencies.deleteWorkspace).toHaveBeenCalledTimes(1);
  });

  test("keeps the workspace and finishes when recording the expiry fails", async () => {
    const dependencies = createDependencies([]);
    vi.mocked(dependencies.recordWorkspaceExpiry).mockRejectedValue(
      new Error("label write failed"),
    );
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const log = vi.spyOn(logger, "log").mockImplementation(() => {});
    using _argv = tailorArgv(["tailordb", "migration", "test", "-e", ".env"]);

    const result = await runMigrationTest(
      { data: "seed", keep: true, keepTtl: "24h" },
      dependencies,
    );

    expect(result.deleted).toBe(false);
    expect(dependencies.deleteWorkspace).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Failed to record an expiry on temporary workspace 44444444-4444-4444-8444-444444444444: label write failed",
    );
    expect(log).toHaveBeenCalledWith(
      `Record one with \`tailor workspace ttl set --ttl 24h --env-file=${path.resolve(".env")} --workspace-id=44444444-4444-4444-8444-444444444444\`.`,
    );
    warn.mockRestore();
    log.mockRestore();
  });

  test("rejects --keep-ttl without --keep before creating anything", async () => {
    const dependencies = createDependencies([]);

    await expect(
      runMigrationTest({ data: "seed", keepTtl: "24h" }, dependencies),
    ).rejects.toMatchObject({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--keep-ttl was given without --keep.",
      suggestion: "Pass --keep together with --keep-ttl, or remove --keep-ttl.",
    });
    expect(dependencies.createWorkspace).not.toHaveBeenCalled();
  });

  test("rejects --keep with a designated target workspace", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);

    await expect(
      runMigrationTest(
        {
          data: "seed",
          targetWorkspaceId: "55555555-5555-4555-8555-555555555555",
          yes: true,
          keep: true,
        },
        dependencies,
      ),
    ).rejects.toThrow(/--keep/);

    expect(events).toEqual([]);
  });

  test("deletes an automatically-created workspace when migration execution fails", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    vi.mocked(dependencies.deployMigrations).mockImplementationOnce(async () => {
      events.push("migrate");
      throw new Error("migration failed");
    });

    await expect(runMigrationTest({ data: "seed" }, dependencies)).rejects.toThrow(
      "migration failed",
    );

    expect(events).toEqual([
      "prepare",
      "create",
      "expiry",
      "lock",
      "baseline",
      "seed",
      "migrate",
      "unlock",
      "delete",
    ]);
  });

  test("does not mask the migration error when temporary-workspace deletion also fails", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(new Error("migration failed"));
    vi.mocked(dependencies.deleteWorkspace).mockRejectedValueOnce(new Error("delete failed"));

    await expect(runMigrationTest({ data: "seed" }, dependencies)).rejects.toThrow(
      "migration failed",
    );
  });

  const testAgain =
    "Fix the failure and run `tailor tailordb migration test` again with the same options.";
  const testAgainWithEmptyTarget =
    "Fix the failure and run `tailor tailordb migration test` again, with an empty workspace as `--target-workspace-id` and the other options unchanged.";
  const partiallyApplied = () =>
    CLIError({
      code: "MIGRATION_PARTIALLY_APPLIED",
      message: "Migration tailordb/0001 failed",
      suggestion: "Fix the failing step in migrate.ts and deploy again.",
      context: { namespace: "tailordb", migrationNumber: 1 },
    });

  test.each([
    { workspace: "a deleted", options: {}, next: testAgain, stays: "" },
    {
      workspace: "a kept",
      options: { keep: true },
      next: testAgain,
      stays:
        " Workspace migration-test (44444444-4444-4444-8444-444444444444) stays as this test left it.",
    },
    {
      workspace: "a designated",
      options: { targetWorkspaceId: "55555555-5555-4555-8555-555555555555", yes: true },
      next: testAgainWithEmptyTarget,
      stays: " Workspace 55555555-5555-4555-8555-555555555555 stays as this test left it.",
    },
    {
      workspace: "an undeletable",
      options: {},
      deleteError: new Error("delete failed"),
      next: testAgain,
      stays:
        " Workspace migration-test (44444444-4444-4444-8444-444444444444) stays as this test left it.",
    },
  ])(
    "says to test again after a migration fails in $workspace workspace",
    async ({ options, deleteError, next, stays }) => {
      const dependencies = createDependencies([]);
      vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(partiallyApplied());
      if (deleteError) {
        vi.mocked(dependencies.deleteWorkspace).mockRejectedValueOnce(deleteError);
      }

      await expect(
        runMigrationTest({ data: "seed", ...options }, dependencies),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        message: "Migration tailordb/0001 failed",
        suggestion: `${next}${stays}`,
        context: { namespace: "tailordb", migrationNumber: 1 },
      });
      for (const deploy of [dependencies.deployBaseline, dependencies.deployMigrations]) {
        expect(deploy).toHaveBeenCalledWith(expect.objectContaining({ testAgain: next }));
      }
    },
  );

  test.each([
    "DEPLOY_PLAN_STALE",
    "MIGRATION_CHECKPOINT_CONFLICT",
    "MIGRATION_CHECKPOINT_UNVERIFIED",
    "MIGRATION_FAILED",
    "MIGRATION_OUTCOME_UNKNOWN",
  ] as const)("says to test again after %s", async (code) => {
    const dependencies = createDependencies([]);
    vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(
      CLIError({ code, message: "failed", suggestion: "Deploy again." }),
    );

    await expect(runMigrationTest({ data: "seed" }, dependencies)).rejects.toMatchObject({
      suggestion: testAgain,
    });
  });

  const checkScript = { suggestion: "Check your migration script." };

  test.each([
    {
      records: "lack a required value",
      refused: () => withErrorDiagnostics(requiredFieldNullValuesError(), checkScript),
      advice: "Check your migration script. ",
    },
    {
      records: "hold a removed enum value",
      refused: () => withErrorDiagnostics(enumValueInUseError(), checkScript),
      advice: "Check your migration script. ",
    },
    {
      records: "duplicate a unique value",
      refused: () => new ConnectError("duplicated key", Code.AlreadyExists),
      advice: "",
    },
  ])(
    "says to test again when records that $records refuse the schema change",
    async ({ refused, advice }) => {
      const dependencies = createDependencies([]);
      const failure = refused();
      vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(failure);

      await expect(runMigrationTest({ data: "seed", keep: true }, dependencies)).rejects.toBe(
        failure,
      );

      expect(getErrorDiagnostics(failure)).toEqual({
        suggestion: `${advice}${testAgain} Workspace migration-test (44444444-4444-4444-8444-444444444444) stays as this test left it.`,
      });
    },
  );

  const unrestored = `${testAgain} Tables that stay restricted: namespace 'tailordb': User.`;

  test.each([
    {
      failed: "a restore that the Platform denies",
      failure: withErrorDiagnostics(new ConnectError("denied", Code.PermissionDenied), {
        code: "MIGRATION_RESTORE_FAILED",
        suggestion: unrestored,
      }),
      advice: unrestored,
    },
    {
      failed: "a restore that records refuse",
      failure: withErrorDiagnostics(new ConnectError("duplicated key", Code.AlreadyExists), {
        code: "MIGRATION_RESTORE_FAILED",
        suggestion: unrestored,
      }),
      advice: unrestored,
    },
    {
      failed: "a rolled-back migration",
      failure: CLIError({
        code: "MIGRATION_ROLLED_BACK",
        message: "failed",
        suggestion: `Migration tailordb/0001 was rolled back. ${testAgain}`,
      }),
      advice: `Migration tailordb/0001 was rolled back. ${testAgain}`,
    },
    {
      failed: "a checkpoint that another deploy changed",
      failure: CLIError({
        code: "MIGRATION_CHECKPOINT_CONFLICT",
        message: "conflict",
        suggestion: `Restricted tables: User. ${testAgain}`,
      }),
      advice: `Restricted tables: User. ${testAgain}`,
    },
  ])("adds only the workspace to the advice of $failed", async ({ failure, advice }) => {
    const dependencies = createDependencies([]);
    vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(failure);

    await expect(runMigrationTest({ data: "seed", keep: true }, dependencies)).rejects.toBe(
      failure,
    );

    const suggestion = `${advice} Workspace migration-test (44444444-4444-4444-8444-444444444444) stays as this test left it.`;
    expect(errorToJson(failure).error.suggestion).toBe(suggestion);
    expect(errorSuggestion(failure)).toBe(suggestion);
  });

  test("keeps the advice of the failure behind a partially applied migration", async () => {
    const dependencies = createDependencies([]);
    vi.mocked(dependencies.deployMigrations).mockRejectedValueOnce(
      CLIError({
        code: "MIGRATION_PARTIALLY_APPLIED",
        message: "failed",
        suggestion: "Deploy again. Check your migration script.",
        cause: withErrorDiagnostics(new Error("null values"), {
          suggestion: "Check your migration script.",
        }),
      }),
    );

    await expect(runMigrationTest({ data: "seed" }, dependencies)).rejects.toMatchObject({
      suggestion: `Check your migration script. ${testAgain}`,
    });
  });

  // karaburi-ignore: advice that testing again does not replace must stay
  test.each([
    CLIError({
      code: "MACHINE_USER_REQUIRED",
      message: "no machine user",
      suggestion: "Add a machine user.",
    }),
    withErrorDiagnostics(new Error("offline"), { suggestion: "Check network connectivity." }),
  ])(
    "keeps the suggestion of a failure that testing again does not fix: $message",
    async (failure) => {
      const before = errorToJson(failure);
      const dependencies = createDependencies([]);
      vi.mocked(dependencies.deployBaseline).mockRejectedValueOnce(failure);

      await expect(runMigrationTest({ data: "seed" }, dependencies)).rejects.toBe(failure);

      expect(before.error.suggestion).toBeTruthy();
      expect(errorToJson(failure)).toEqual(before);
    },
  );

  test("reports the orphaned workspace ID when deletion is the only failure", async () => {
    const events: string[] = [];
    const dependencies = createDependencies(events);
    vi.mocked(dependencies.deleteWorkspace).mockRejectedValueOnce(new Error("delete failed"));

    await expect(runMigrationTest({ data: "seed" }, dependencies)).rejects.toThrow(
      /44444444-4444-4444-8444-444444444444.*delete failed/,
    );
  });

  test("points at the workspace delete command for the orphaned workspace", async () => {
    const dependencies = createDependencies([]);
    vi.mocked(dependencies.deleteWorkspace).mockRejectedValueOnce(new Error("delete failed"));
    using _argv = tailorArgv(["tailordb", "migration", "test", "-e", ".env"]);

    await expect(
      runMigrationTest({ data: "seed", profile: "staging" }, dependencies),
    ).rejects.toMatchObject({
      code: "MIGRATION_TEST_WORKSPACE_CLEANUP_FAILED",
      suggestion: "Delete the temporary workspace manually with TAILOR_PLATFORM_PROFILE=staging.",
      next: {
        command: "tailor",
        args: [
          "workspace",
          "delete",
          `--env-file=${path.resolve(".env")}`,
          "--workspace-id=44444444-4444-4444-8444-444444444444",
        ],
      },
    });
  });
});
