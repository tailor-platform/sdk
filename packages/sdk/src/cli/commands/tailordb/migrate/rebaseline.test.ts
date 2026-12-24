import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { formatConfigArg } from "#/cli/args/args";
import { loadConfigFile } from "#/cli/config/config-loader";
import { SCHEMA_SNAPSHOT_VERSION } from "#/cli/tailordb/migrate/diff-calculator";
import {
  parsedType,
  snapshotType,
  writeDiff,
  writeInitialSchema,
  writeRebaselineMarker,
} from "#/cli/tailordb/migrate/test-helpers/schema-fixtures";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { rebaselineCommand } from "./rebaseline";
import { migrationDbConfig } from "./test-helpers/migration-config";
import type { CLIError } from "#/cli/errors/errors";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";

const workspaceId = "12345678-1234-4abc-8def-123456789012";

const state = vi.hoisted(() => ({
  migrationsDir: "",
  localTypes: {} as Record<string, unknown>,
}));

const client = mockOperatorClient({
  getMetadata: {},
  setMetadata: {},
  listTailorDBTypes: {},
  listTailorDBGQLPermissions: {},
});

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: { confirm: vi.fn() },
}));

vi.mock("#/cli/services/application", () => ({
  defineApplication: vi.fn(() => ({
    tailorDBServices: [
      {
        namespace: "tailordb",
        config: { files: [] },
        loadTypes: vi.fn().mockResolvedValue(undefined),
        processNamespacePlugins: vi.fn().mockResolvedValue(undefined),
        get types() {
          return state.localTypes;
        },
      },
    ],
  })),
}));

function mockConfig(namespaces: string[] = ["tailordb"]): void {
  vi.mocked(loadConfigFile).mockResolvedValue({
    kind: "config",
    config: {
      path: configPath(),
      db: migrationDbConfig(namespaces, state.migrationsDir),
    },
    plugins: [],
  } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
}

function remoteType(name: string): MessageInitShape<typeof TailorDBTypeSchema> {
  return {
    name,
    schema: {
      fields: {
        id: {
          type: "uuid",
          required: true,
          allowedValues: [],
          validate: [],
          fields: {},
        },
        name: {
          type: "string",
          required: true,
          allowedValues: [],
          validate: [],
          fields: {},
        },
      },
      settings: {
        pluralForm: `${name}s`,
        aggregation: false,
        bulkUpsert: false,
        publishRecordEvents: false,
        disableGqlOperations: {
          create: false,
          update: false,
          delete: false,
          read: false,
        },
      },
      relationships: {},
      indexes: {},
      files: {},
    },
  };
}

function configPath(): string {
  return path.join(path.dirname(state.migrationsDir), "tailor.config.ts");
}

function migrationDirectories(): string[] {
  return fs
    .readdirSync(state.migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
}

describe("tailordb migration rebaseline", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using tmp = tempDir("tailordb-migration-rebaseline-test-");
    const tmpDir = tmp.dir;
    state.migrationsDir = path.join(tmpDir, "migrations");

    writeInitialSchema(state.migrationsDir, { User: snapshotType("User") });
    writeDiff(state.migrationsDir, 1, [
      { kind: "table_added", typeName: "Post", after: snapshotType("Post") },
    ]);
    fs.writeFileSync(path.join(state.migrationsDir, "0001", "migrate.ts"), "export {};");
    fs.writeFileSync(path.join(state.migrationsDir, "0001", "db.ts"), "export {};");
    state.localTypes = { User: parsedType("User"), Post: parsedType("Post") };
    mockConfig();

    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001", "sdk-name": "my-app" } },
    });
    client.setMetadata.mockResolvedValue({});
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [remoteType("User"), remoteType("Post")],
      nextPageToken: "",
    });
    client.listTailorDBGQLPermissions.mockResolvedValue({ permissions: [], nextPageToken: "" });
    platformLoginForTest({ workspaceId, profiles: { staging: { workspaceId } } });
    deps = fakeCliDeps({ client });
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    await runTest();

    vi.restoreAllMocks();
    client.getMetadata.mockReset();
    client.setMetadata.mockReset();
    client.listTailorDBTypes.mockReset();
    client.listTailorDBGQLPermissions.mockReset();
  });

  test("collapses the full history into a current-format baseline and resets the checkpoint", async () => {
    fs.writeFileSync(path.join(state.migrationsDir, "README.md"), "migration notes");
    fs.mkdirSync(path.join(state.migrationsDir, "fixtures"));
    fs.writeFileSync(path.join(state.migrationsDir, "fixtures", "seed.json"), "{}");
    fs.mkdirSync(path.join(state.migrationsDir, "2026"));
    fs.writeFileSync(path.join(state.migrationsDir, "2026", "notes.md"), "not a migration");
    fs.writeFileSync(path.join(state.migrationsDir, "9999"), "not a migration directory");

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(true);
    expect(migrationDirectories()).toEqual(["0000", "2026", "fixtures"]);
    const baseline = JSON.parse(
      fs.readFileSync(path.join(state.migrationsDir, "0000", "schema.json"), "utf-8"),
    ) as {
      version: number;
      tables: Record<string, unknown>;
      rebaseline: {
        historyId: string;
        replacedHistoryId: string | null;
        replacedLatestMigration: number;
      };
    };
    expect(baseline.version).toBe(SCHEMA_SNAPSHOT_VERSION);
    expect(Object.keys(baseline.tables).toSorted()).toEqual(["Post", "User"]);
    expect(baseline).toMatchObject({ namespace: "tailordb" });
    expect(baseline.rebaseline).toEqual({
      historyId: expect.stringMatching(/^h[a-z0-9_-]+$/),
      replacedHistoryId: null,
      replacedLatestMigration: 1,
    });
    expect(fs.readFileSync(path.join(state.migrationsDir, "README.md"), "utf-8")).toBe(
      "migration notes",
    );
    expect(fs.readFileSync(path.join(state.migrationsDir, "fixtures", "seed.json"), "utf-8")).toBe(
      "{}",
    );
    expect(fs.readFileSync(path.join(state.migrationsDir, "2026", "notes.md"), "utf-8")).toBe(
      "not a migration",
    );
    expect(fs.readFileSync(path.join(state.migrationsDir, "9999"), "utf-8")).toBe(
      "not a migration directory",
    );
    expect(vi.mocked(process.stderr.write).mock.calls.flat().join("")).toContain(
      "Committed migration files will remain in Git history. Preserve any uncommitted files before continuing.",
    );
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          "sdk-migration": "m0000",
          "sdk-migration-history": baseline.rebaseline.historyId,
          "sdk-name": "my-app",
        },
      }),
    );
  });

  test("prints the new baseline under JSON output", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(true);
    const schemaPath = path.join(state.migrationsDir, "0000", "schema.json");
    const baseline = JSON.parse(fs.readFileSync(schemaPath, "utf-8")) as {
      rebaseline: { historyId: string };
    };
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId,
      namespace: "tailordb",
      historyId: baseline.rebaseline.historyId,
      replacedHistoryId: null,
      replacedLatestMigration: 1,
      schemaPath,
    });
  });

  test("records the previous generation when re-baselining an existing rebaseline history", async () => {
    writeRebaselineMarker(state.migrationsDir, "hprevious", { replacedLatestMigration: 7 });
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: {
          "sdk-migration": "m0001",
          "sdk-migration-history": "hprevious",
          "sdk-name": "my-app",
        },
      },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(true);
    const schemaPath = path.join(state.migrationsDir, "0000", "schema.json");
    const baseline = JSON.parse(fs.readFileSync(schemaPath, "utf-8")) as {
      rebaseline: {
        historyId: string;
        replacedHistoryId: string | null;
        replacedLatestMigration: number;
      };
    };
    expect(baseline.rebaseline).toEqual({
      historyId: expect.stringMatching(/^h[a-z0-9_-]+$/),
      replacedHistoryId: "hprevious",
      replacedLatestMigration: 1,
    });
    expect(baseline.rebaseline.historyId).not.toBe("hprevious");
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({
          "sdk-migration": "m0000",
          "sdk-migration-history": baseline.rebaseline.historyId,
        }),
      }),
    );
  });

  test("refuses to re-baseline while a migration is in progress", async () => {
    const schemaPath = path.join(state.migrationsDir, "0000", "schema.json");
    const before = fs.readFileSync(schemaPath, "utf-8");
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001", "sdk-migration-in-progress": "m0002" } },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/partially applied/);
    expect(fs.readFileSync(schemaPath, "utf-8")).toBe(before);
  });

  test("refuses to re-baseline with the leftover record of a migration the checkpoint covers", async () => {
    const schemaPath = path.join(state.migrationsDir, "0000", "schema.json");
    const before = fs.readFileSync(schemaPath, "utf-8");
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001", "sdk-migration-in-progress": "m0001" } },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_IN_PROGRESS",
      message: expect.stringContaining("already covers"),
    });
    expect(fs.readFileSync(schemaPath, "utf-8")).toBe(before);
  });

  test("refuses to re-baseline while a deploy's maintenance mode record remains", async () => {
    const schemaPath = path.join(state.migrationsDir, "0000", "schema.json");
    const before = fs.readFileSync(schemaPath, "utf-8");
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" } },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_MAINTENANCE_MODE_RECORDED",
      suggestion: expect.stringContaining("migration resolve --maintenance"),
    });
    expect(fs.readFileSync(schemaPath, "utf-8")).toBe(before);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("says a deploy finishes the table deletion while a removed table of the committed migration is not deleted yet", async () => {
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: {
          "sdk-migration": "m0001",
          "sdk-maintenance-mode": "m0001",
          "sdk-migration-cleanup": "m0001",
        },
      },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    const suggestion = (result.error as { suggestion?: string }).suggestion ?? "";
    expect(suggestion).toContain("not deleted yet");
    expect(suggestion).toContain("tailor deploy");
    expect(suggestion).not.toContain("another checkpoint");
    expect(suggestion).not.toContain("MIGRATION_REMOTE_DRIFT");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("points to deploy when the maintenance mode record names another checkpoint", async () => {
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001", "sdk-maintenance-mode": "m0002" } },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_MAINTENANCE_MODE_RECORDED",
      suggestion: expect.stringMatching(
        /tailor deploy.*MIGRATION_REMOTE_DRIFT.*migration sync 0001/s,
      ),
    });
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects ungenerated local schema changes before reading the remote", async () => {
    state.localTypes = { User: parsedType("User") };

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(
      /migration history must reproduce the current local schema/i,
    );
    expect(result.error).toMatchObject({
      code: "MIGRATION_HISTORY_MISMATCH",
      suggestion: expect.stringContaining(
        `First run \`tailor tailordb migration generate ${formatConfigArg(configPath())}\`.`,
      ),
    });
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.getMetadata).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("writes the selected namespace instead of preserving a stale snapshot namespace", async () => {
    const schemaPath = path.join(state.migrationsDir, "0000", "schema.json");
    const schema = JSON.parse(fs.readFileSync(schemaPath, "utf-8")) as Record<string, unknown>;
    fs.writeFileSync(schemaPath, JSON.stringify({ ...schema, namespace: "stale-namespace" }));

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(true);
    const baseline = JSON.parse(fs.readFileSync(schemaPath, "utf-8")) as {
      namespace: string;
    };
    expect(baseline.namespace).toBe("tailordb");
  });

  test("rejects when the connected workspace has not applied the latest migration", async () => {
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0000", "sdk-name": "my-app" } },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/must be at the latest migration 0001/i);
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.listTailorDBTypes).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects when the connected workspace schema differs from the latest snapshot", async () => {
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [remoteType("User")],
      nextPageToken: "",
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/remote schema must match the latest migration/i);
    expect(result.error).toMatchObject({ code: "REBASELINE_REMOTE_SCHEMA_MISMATCH" });
    const { suggestion } = result.error as CLIError;
    expect(suggestion).toContain(
      `tailor tailordb migration sync 0001 --namespace tailordb ${formatConfigArg(configPath())} --workspace-id=${workspaceId}\`, which removes the fields that migration does not have and deletes the tables it does not have together with their data`,
    );
    expect(suggestion).not.toContain("--force");
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects an invalid connected workspace history marker", async () => {
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0001", "sdk-migration-history": "INVALID!" },
      },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/invalid migration history marker/i);
    expect(result.error).toMatchObject({ code: "REBASELINE_REMOTE_HISTORY_INVALID" });
    expect((result.error as CLIError).suggestion).toContain(
      `tailor tailordb migration sync 0001 --force --namespace tailordb ${formatConfigArg(configPath())} --workspace-id=${workspaceId}\`, which removes the fields that migration does not have and deletes the tables it does not have together with their data`,
    );
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects a connected workspace from a different migration history", async () => {
    writeRebaselineMarker(state.migrationsDir, "hcurrent");
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0001", "sdk-migration-history": "hother" },
      },
    });

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/does not match the local migration history/i);
    expect(result.error).toMatchObject({
      code: "REBASELINE_REMOTE_HISTORY_MISMATCH",
      context: { remoteHistoryId: "hother", localHistoryId: "hcurrent" },
    });
    expect((result.error as CLIError).suggestion).toContain(
      `tailor tailordb migration sync 0001 --force --namespace tailordb ${formatConfigArg(configPath())} --workspace-id=${workspaceId}\`, which removes the fields that migration does not have and deletes the tables it does not have together with their data`,
    );
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects a connected workspace history change while waiting for confirmation", async () => {
    writeRebaselineMarker(state.migrationsDir, "hcurrent");
    client.getMetadata
      .mockResolvedValueOnce({
        metadata: {
          labels: { "sdk-migration": "m0001", "sdk-migration-history": "hcurrent" },
        },
      })
      .mockResolvedValueOnce({
        metadata: {
          labels: { "sdk-migration": "m0001", "sdk-migration-history": "hcurrent" },
        },
      })
      .mockResolvedValueOnce({
        metadata: {
          labels: { "sdk-migration": "m0001", "sdk-migration-history": "hother" },
        },
      });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/history changed while waiting for confirmation/i);
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("asks for a rerun when the history marker becomes invalid while waiting for confirmation", async () => {
    client.getMetadata
      .mockResolvedValueOnce({ metadata: { labels: { "sdk-migration": "m0001" } } })
      .mockResolvedValueOnce({ metadata: { labels: { "sdk-migration": "m0001" } } })
      .mockResolvedValueOnce({
        metadata: { labels: { "sdk-migration": "m0001", "sdk-migration-history": "INVALID!" } },
      });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "REBASELINE_REMOTE_HISTORY_INVALID",
      suggestion: expect.stringMatching(/run the command again/i),
    });
    expect((result.error as CLIError).suggestion).not.toContain("--force");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("fails without changing local or remote state when confirmation is declined", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "REBASELINE_CANCELLED" });
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects migration files changed while waiting for confirmation", async () => {
    vi.mocked(prompt.confirm).mockImplementation(async () => {
      fs.writeFileSync(path.join(state.migrationsDir, "0001", "migrate.ts"), "export const x = 1;");
      return true;
    });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/migration files changed while waiting for confirmation/i);
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects orphaned migration artifacts added while waiting for confirmation", async () => {
    vi.mocked(prompt.confirm).mockImplementation(async () => {
      const orphanDir = path.join(state.migrationsDir, "0005");
      fs.mkdirSync(orphanDir);
      fs.writeFileSync(path.join(orphanDir, "migrate.ts"), "export {};");
      return true;
    });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Migration 0005 has migrate.ts but no diff.json");
    expect(migrationDirectories()).toEqual(["0000", "0001", "0005"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects a test-only migration directory added while waiting for confirmation", async () => {
    vi.mocked(prompt.confirm).mockImplementation(async () => {
      const testOnlyDir = path.join(state.migrationsDir, "0005");
      fs.mkdirSync(testOnlyDir);
      fs.writeFileSync(path.join(testOnlyDir, "migrate.test.ts"), "export {};");
      return true;
    });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Migration 0005 has migrate.test.ts but no diff.json");
    expect(migrationDirectories()).toEqual(["0000", "0001", "0005"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects extra files added to a migration directory while waiting for confirmation", async () => {
    const notesPath = path.join(state.migrationsDir, "0001", "notes.md");
    vi.mocked(prompt.confirm).mockImplementation(async () => {
      fs.writeFileSync(notesPath, "keep me");
      return true;
    });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/migration files changed while waiting for confirmation/i);
    expect(fs.readFileSync(notesPath, "utf-8")).toBe("keep me");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects migration script target changes while waiting for confirmation", async () => {
    const scriptPath = path.join(state.migrationsDir, "0001", "migrate.ts");
    const targetPath = path.join(path.dirname(state.migrationsDir), "migration-script.ts");
    fs.rmSync(scriptPath);
    fs.writeFileSync(targetPath, "export const version = 1;");
    fs.symlinkSync(targetPath, scriptPath);
    vi.mocked(prompt.confirm).mockImplementation(async () => {
      fs.writeFileSync(targetPath, "export const version = 2;");
      return true;
    });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/migration files changed while waiting for confirmation/i);
    expect(fs.readFileSync(targetPath, "utf-8")).toContain("version = 2");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects local type changes made while waiting for confirmation", async () => {
    vi.mocked(prompt.confirm).mockImplementation(async () => {
      state.localTypes = { User: parsedType("User") };
      return true;
    });

    const result = await runCommand(rebaselineCommand, [], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(
      /migration history must reproduce the current local schema/i,
    );
    expect(migrationDirectories()).toEqual(["0000", "0001"]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("requires --namespace when multiple namespaces have migrations", async () => {
    mockConfig(["tailordb", "analyticsdb"]);

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/specify namespace with --namespace/);
    expect(client.getMetadata).not.toHaveBeenCalled();
  });

  test("supports a migration directory configured through a symbolic link", async () => {
    const actualMigrationsDir = state.migrationsDir;
    const linkedMigrationsDir = path.join(path.dirname(actualMigrationsDir), "linked-migrations");
    fs.symlinkSync(actualMigrationsDir, linkedMigrationsDir, "dir");
    state.migrationsDir = linkedMigrationsDir;
    mockConfig();

    const result = await runCommand(rebaselineCommand, ["--yes"], { deps });

    expect(result.success).toBe(true);
    expect(migrationDirectories()).toEqual(["0000"]);
    expect(client.setMetadata).toHaveBeenCalledOnce();
  });

  test("keeps the activated baseline when the checkpoint update fails", async () => {
    client.setMetadata.mockRejectedValue(new Error("metadata unavailable"));

    const result = await runCommand(
      rebaselineCommand,
      [
        "--yes",
        "--namespace",
        "tailordb",
        "--workspace-id",
        "87654321-4321-4cba-8fed-210987654321",
        "--profile",
        "staging",
      ],
      { deps },
    );

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/local migration history was re-baselined/i);
    expect(result.error).toMatchObject({ code: "REBASELINE_CHECKPOINT_UPDATE_FAILED" });
    const { suggestion } = result.error as CLIError;
    expect(suggestion).toContain("tailor tailordb migration sync 0000 --force");
    expect(suggestion).toContain("--namespace tailordb");
    expect(suggestion).toContain("--config");
    expect(suggestion).toContain("--workspace-id=87654321-4321-4cba-8fed-210987654321");
    expect(suggestion).toContain("--profile=staging");
    expect(suggestion).toContain(
      `\`tailor deploy ${formatConfigArg(configPath())} --workspace-id=87654321-4321-4cba-8fed-210987654321 --profile=staging\``,
    );
    expect(migrationDirectories()).toEqual(["0000"]);
  });
});
