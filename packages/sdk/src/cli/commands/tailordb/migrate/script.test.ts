import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configOf } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { SCHEMA_SNAPSHOT_VERSION } from "#/cli/tailordb/migrate/diff-calculator";
import { analyzeMigrationScript } from "#/cli/tailordb/migrate/script-form";
import {
  formatMigrationNumber,
  loadDiff,
  DB_PGLITE_SCHEMA_FILE_NAME,
  DB_TYPES_FILE_NAME,
  DIFF_FILE_NAME,
  MIGRATE_FILE_NAME,
  MIGRATE_PGLITE_TEST_FILE_NAME,
  MIGRATE_TEST_FILE_NAME,
} from "#/cli/tailordb/migrate/snapshot";
import { createMockMigrationDiff } from "#/cli/tailordb/migrate/test-helpers/migration-diff";
import {
  snapshotType,
  writeInitialSchema,
} from "#/cli/tailordb/migrate/test-helpers/schema-fixtures";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { canPrompt } from "#/cli/ui/prompt";
import { kyselyTypePlugin } from "#/plugin/builtin/kysely-type/index";
import {
  addMigrationScriptFiles,
  clearMigrationScriptSkipped,
  isPgliteAvailable,
  markMigrationScriptSkipped,
  resolveTargetNamespace,
  scriptCommand,
} from "./script";
import type { MigrationDiff } from "#/cli/tailordb/migrate/diff-calculator";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", async (importOriginal) => ({
  ...(await importOriginal()),
  canPrompt: vi.fn(() => false),
}));

function writeDiffFile(baseDir: string, migrationNumber: number, diff: MigrationDiff): string {
  const migDir = path.join(baseDir, formatMigrationNumber(migrationNumber));
  fs.mkdirSync(migDir, { recursive: true });
  const diffPath = path.join(migDir, DIFF_FILE_NAME);
  fs.writeFileSync(diffPath, JSON.stringify(diff, null, 2));
  return diffPath;
}

function writeMigrateFile(baseDir: string, migrationNumber: number): void {
  const migDir = path.join(baseDir, formatMigrationNumber(migrationNumber));
  fs.mkdirSync(migDir, { recursive: true });
  fs.writeFileSync(path.join(migDir, MIGRATE_FILE_NAME), "export async function main() {}");
}

function installPglite(baseDir: string): void {
  const pgliteDir = path.join(baseDir, "node_modules", "@electric-sql", "pglite");
  fs.mkdirSync(pgliteDir, { recursive: true });
  fs.writeFileSync(path.join(pgliteDir, "package.json"), '{"name":"@electric-sql/pglite"}');
}

function writeInexpressibleInitialSchema(baseDir: string): void {
  writeInitialSchema(baseDir, {
    User: {
      ...snapshotType("User"),
      fields: {
        ...snapshotType("User").fields,
        code: { type: "string", required: true, serial: { start: 1, format: "%d-%d" } },
      },
    },
  });
}

describe("addMigrationScriptFiles", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = tempDirForTest(".migrate-script-add-", { parent: import.meta.dirname });
  });

  function setupMigration(diffOverrides: Partial<MigrationDiff> = {}): void {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff(diffOverrides));
  }

  function migrationFile(name: string): string {
    return path.join(testDir, formatMigrationNumber(1), name);
  }

  test("creates migrate.ts and db.ts without a test file by default", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 });

    expect(result.migratePath).toBe(migrationFile(MIGRATE_FILE_NAME));
    expect(result.dbTypesPath).toBe(migrationFile(DB_TYPES_FILE_NAME));
    expect(result.testPath).toBeUndefined();
    expect(fs.existsSync(migrationFile(MIGRATE_FILE_NAME))).toBe(true);
    expect(fs.existsSync(migrationFile(DB_TYPES_FILE_NAME))).toBe(true);
    expect(fs.existsSync(migrationFile(MIGRATE_TEST_FILE_NAME))).toBe(false);
  });

  test("records temporal: true in diff.json when db.ts is generated with Temporal types", async () => {
    setupMigration();

    await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      modes: { temporal: true },
    });

    expect(JSON.parse(fs.readFileSync(migrationFile(DIFF_FILE_NAME), "utf-8")).temporal).toBe(true);
  });

  test("records the date default in diff.json when the script is added", async () => {
    setupMigration();

    await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      modes: { dateDefault: "temporal" },
    });

    expect(
      JSON.parse(fs.readFileSync(migrationFile(DIFF_FILE_NAME), "utf-8")).dateRepresentation,
    ).toBe("temporal");
  });

  test("raises a legacy migration to the current format version when recording temporal", async () => {
    setupMigration({ version: 3 });

    await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      modes: { temporal: true },
    });

    expect(JSON.parse(fs.readFileSync(migrationFile(DIFF_FILE_NAME), "utf-8")).version).toBe(
      SCHEMA_SNAPSHOT_VERSION,
    );
  });

  test("raises a legacy migration to the current format version when recording the date default", async () => {
    setupMigration({ version: 3 });

    await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      modes: { dateDefault: "temporal" },
    });

    expect(JSON.parse(fs.readFileSync(migrationFile(DIFF_FILE_NAME), "utf-8")).version).toBe(
      SCHEMA_SNAPSHOT_VERSION,
    );
  });

  test("keeps a legacy migration's format version when db.ts uses Date types", async () => {
    setupMigration({ version: 3 });

    await addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 });

    expect(JSON.parse(fs.readFileSync(migrationFile(DIFF_FILE_NAME), "utf-8")).version).toBe(3);
  });

  test("creates db.pglite.ts next to db.ts", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 });

    expect(result.pgliteSchemaPath).toBe(migrationFile(DB_PGLITE_SCHEMA_FILE_NAME));
    expect(fs.readFileSync(result.pgliteSchemaPath!, "utf-8")).toContain(
      'export const pgliteSchema = {\n  "tailordb": `CREATE TABLE IF NOT EXISTS "User" (',
    );
  });

  test("scaffolds migrate.pglite.test.ts with withTest when PGlite is installed", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      pgliteAvailable: true,
    });

    expect(result.testPath).toBe(migrationFile(MIGRATE_TEST_FILE_NAME));
    expect(result.pgliteTestPath).toBe(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME));
    const content = fs.readFileSync(result.pgliteTestPath!, "utf-8");
    expect(content).toContain('import { pgliteSchema } from "./db.pglite"');
    expect(content).toContain("pglite.exec(pgliteSchema.tailordb)");
    expect(content).toContain("createKyselyPGlite<Unmigrated<Database>>(pglite)");
  });

  test("scaffolds a Temporal PGlite test when db.ts is generated with Temporal types", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      pgliteAvailable: true,
      modes: { temporal: true },
    });

    expect(fs.readFileSync(result.pgliteTestPath!, "utf-8")).toContain(
      "createKyselyPGlite<Unmigrated<Database>>(pglite, { temporal: true })",
    );
  });

  test("skips the PGlite test scaffold when PGlite is not installed", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      pgliteAvailable: false,
    });

    expect(result.testPath).toBe(migrationFile(MIGRATE_TEST_FILE_NAME));
    expect(result.pgliteTestPath).toBeUndefined();
    expect(fs.existsSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME))).toBe(false);
  });

  test("writes db.pglite.ts when adding tests to a script that predates it", async () => {
    setupMigration();
    writeMigrateFile(testDir, 1);
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    expect(result.dbTypesPath).toBeUndefined();
    expect(result.pgliteSchemaPath).toBe(migrationFile(DB_PGLITE_SCHEMA_FILE_NAME));
    expect(fs.existsSync(result.pgliteSchemaPath!)).toBe(true);
  });

  test.each([
    {
      missing: MIGRATE_PGLITE_TEST_FILE_NAME,
      existing: MIGRATE_TEST_FILE_NAME,
      added: "pgliteTestPath",
      kept: "testPath",
    },
    {
      missing: MIGRATE_TEST_FILE_NAME,
      existing: MIGRATE_PGLITE_TEST_FILE_NAME,
      added: "testPath",
      kept: "pgliteTestPath",
    },
  ] as const)(
    "adds only the missing $missing when the other test already exists",
    async ({ missing, existing, added, kept }) => {
      setupMigration();
      writeMigrateFile(testDir, 1);
      fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
      fs.writeFileSync(migrationFile(DB_PGLITE_SCHEMA_FILE_NAME), "// existing schema");
      fs.writeFileSync(migrationFile(existing), "// existing test");

      const result = await addMigrationScriptFiles({
        migrationsDir: testDir,
        migrationNumber: 1,
        withTest: true,
        pgliteAvailable: true,
      });

      expect(result[added]).toBe(migrationFile(missing));
      expect(result[kept]).toBeUndefined();
      expect(result.pgliteSchemaPath).toBeUndefined();
      expect(fs.readFileSync(migrationFile(existing), "utf-8")).toBe("// existing test");
    },
  );

  test.each([
    {
      pgliteAvailable: true,
      testFiles: [MIGRATE_TEST_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
      error: /Migration tests already exist/,
    },
    {
      pgliteAvailable: false,
      testFiles: [MIGRATE_TEST_FILE_NAME],
      error: /Migration test already exists/,
    },
  ])(
    "throws when every requested file already exists (PGlite installed: $pgliteAvailable)",
    async ({ pgliteAvailable, testFiles, error }) => {
      setupMigration();
      writeMigrateFile(testDir, 1);
      fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
      fs.writeFileSync(migrationFile(DB_PGLITE_SCHEMA_FILE_NAME), "// existing schema");
      for (const file of testFiles) fs.writeFileSync(migrationFile(file), "// existing test");

      await expect(
        addMigrationScriptFiles({
          migrationsDir: testDir,
          migrationNumber: 1,
          withTest: true,
          pgliteAvailable,
        }),
      ).rejects.toThrow(error);
    },
  );

  test.each([
    { pgliteAvailable: true, testFiles: [MIGRATE_TEST_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME] },
    { pgliteAvailable: false, testFiles: [MIGRATE_TEST_FILE_NAME] },
  ])(
    "restores a missing db.pglite.ts when the requested tests already exist (PGlite installed: $pgliteAvailable)",
    async ({ pgliteAvailable, testFiles }) => {
      setupMigration();
      writeMigrateFile(testDir, 1);
      fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
      for (const file of testFiles) fs.writeFileSync(migrationFile(file), "// existing test");

      const result = await addMigrationScriptFiles({
        migrationsDir: testDir,
        migrationNumber: 1,
        withTest: true,
        pgliteAvailable,
      });

      expect(result).toEqual({
        pgliteSchemaPath: migrationFile(DB_PGLITE_SCHEMA_FILE_NAME),
        pgliteTestRequested: false,
      });
      expect(fs.readFileSync(result.pgliteSchemaPath!, "utf-8")).toContain(
        "export const pgliteSchema",
      );
      for (const file of testFiles) {
        expect(fs.readFileSync(migrationFile(file), "utf-8")).toBe("// existing test");
      }
    },
  );

  test("creates migrate.ts when the requested tests exist without it", async () => {
    setupMigration();
    fs.writeFileSync(migrationFile(DB_PGLITE_SCHEMA_FILE_NAME), "// existing schema");
    fs.writeFileSync(migrationFile(MIGRATE_TEST_FILE_NAME), "// existing unit test");
    fs.writeFileSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME), "// existing pglite test");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      pgliteAvailable: true,
    });

    expect(result.migratePath).toBe(migrationFile(MIGRATE_FILE_NAME));
    expect(result.testPath).toBeUndefined();
    expect(result.pgliteTestPath).toBeUndefined();
    expect(fs.readFileSync(migrationFile(MIGRATE_TEST_FILE_NAME), "utf-8")).toBe(
      "// existing unit test",
    );
    expect(fs.readFileSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME), "utf-8")).toBe(
      "// existing pglite test",
    );
  });

  function setupInexpressibleMigration(diffOverrides: Partial<MigrationDiff> = {}): void {
    writeInexpressibleInitialSchema(testDir);
    writeDiffFile(testDir, 1, createMockMigrationDiff(diffOverrides));
  }

  test.each([
    { script: "a new migrate.ts", migrateExists: false },
    { script: "an existing migrate.ts", migrateExists: true },
  ])(
    "skips the PGlite test when db.pglite.ts could not be generated for $script",
    async ({ migrateExists }) => {
      setupInexpressibleMigration();
      if (migrateExists) {
        writeMigrateFile(testDir, 1);
        fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
      }

      const result = await addMigrationScriptFiles({
        migrationsDir: testDir,
        migrationNumber: 1,
        withTest: true,
        pgliteAvailable: true,
      });

      expect(result.pgliteSchemaPath).toBeUndefined();
      expect(result.pgliteSchemaError).toMatch(/"User"\."code"/);
      expect(result.testPath).toBe(migrationFile(MIGRATE_TEST_FILE_NAME));
      expect(result.pgliteTestPath).toBeUndefined();
      expect(fs.existsSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME))).toBe(false);
    },
  );

  test.each([
    {
      when: "the run has nothing else to add",
      migrateExists: true,
      existing: [MIGRATE_TEST_FILE_NAME],
      scriptSkipped: false,
      suggestion: undefined,
    },
    {
      when: "both tests exist",
      migrateExists: true,
      existing: [MIGRATE_TEST_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
      scriptSkipped: false,
      suggestion: expect.stringContaining(MIGRATE_PGLITE_TEST_FILE_NAME),
    },
    {
      when: "migrate.pglite.test.ts exists beside a missing migrate.test.ts",
      migrateExists: true,
      existing: [MIGRATE_PGLITE_TEST_FILE_NAME],
      scriptSkipped: false,
      suggestion: expect.stringContaining(MIGRATE_PGLITE_TEST_FILE_NAME),
    },
    {
      when: "migrate.pglite.test.ts exists after clearing a stale skip record",
      migrateExists: true,
      existing: [MIGRATE_TEST_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
      scriptSkipped: true,
      suggestion: expect.stringContaining(MIGRATE_PGLITE_TEST_FILE_NAME),
    },
    {
      when: "migrate.pglite.test.ts exists beside a missing migrate.ts",
      migrateExists: false,
      existing: [MIGRATE_TEST_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
      scriptSkipped: false,
      suggestion: expect.stringContaining(MIGRATE_PGLITE_TEST_FILE_NAME),
    },
  ])(
    "rejects a db.pglite.ts it cannot generate when $when",
    async ({ migrateExists, existing, scriptSkipped, suggestion }) => {
      setupInexpressibleMigration(
        scriptSkipped
          ? { scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" } }
          : {},
      );
      if (migrateExists) {
        writeMigrateFile(testDir, 1);
        fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
      }
      for (const file of existing) fs.writeFileSync(migrationFile(file), "// existing test");
      const filesBefore = fs.readdirSync(path.dirname(migrationFile(DIFF_FILE_NAME))).toSorted();

      await expect(
        addMigrationScriptFiles({
          migrationsDir: testDir,
          migrationNumber: 1,
          withTest: true,
          pgliteAvailable: true,
        }),
      ).rejects.toMatchObject({
        code: "MIGRATION_PGLITE_SCHEMA_UNSUPPORTED",
        message: expect.stringMatching(/"User"\."code"/),
        suggestion,
        cause: expect.any(Error),
      });
      expect(fs.readdirSync(path.dirname(migrationFile(DIFF_FILE_NAME))).toSorted()).toEqual(
        filesBefore,
      );
    },
  );

  test.each([
    { when: "migrate.test.ts exists", existing: [MIGRATE_TEST_FILE_NAME] },
    {
      when: "db.pglite.ts was written by hand beside migrate.pglite.test.ts",
      existing: [DB_PGLITE_SCHEMA_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
    },
  ])(
    "creates migrate.ts for a schema db.pglite.ts cannot express when $when",
    async ({ existing }) => {
      setupInexpressibleMigration();
      for (const file of existing) fs.writeFileSync(migrationFile(file), "// existing");

      const result = await addMigrationScriptFiles({
        migrationsDir: testDir,
        migrationNumber: 1,
        withTest: true,
        pgliteAvailable: true,
      });

      expect(result.migratePath).toBe(migrationFile(MIGRATE_FILE_NAME));
    },
  );

  test("writes nothing when the previous schema cannot be reconstructed", async () => {
    writeDiffFile(testDir, 1, createMockMigrationDiff());

    await expect(
      addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 }),
    ).rejects.toThrow(/schema/);
    expect(fs.existsSync(migrationFile(MIGRATE_FILE_NAME))).toBe(false);
    expect(fs.existsSync(migrationFile(DB_TYPES_FILE_NAME))).toBe(false);
  });

  test("keeps an existing migrate.pglite.test.ts and adds the unit test", async () => {
    setupMigration();
    fs.writeFileSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME), "// existing pglite test");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      pgliteAvailable: true,
    });

    expect(result.testPath).toBe(migrationFile(MIGRATE_TEST_FILE_NAME));
    expect(result.pgliteTestPath).toBeUndefined();
    expect(fs.readFileSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME), "utf-8")).toBe(
      "// existing pglite test",
    );
  });

  test("creates migrate.ts as steps by default", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 });

    expect(analyzeMigrationScript(result.migratePath!)).toEqual({
      kind: "steps",
      order: ["migrate"],
    });
  });

  test("scaffolds the test against steps by default", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    const content = fs.readFileSync(result.testPath!, "utf-8");
    expect(content).toContain('const { steps } = await import("./migrate");');
    expect(content).toContain("runMigrationSteps(steps");
  });

  test("scaffolds the test against steps when the existing script exports steps", async () => {
    setupMigration();
    fs.mkdirSync(path.dirname(migrationFile(MIGRATE_FILE_NAME)), { recursive: true });
    fs.writeFileSync(
      migrationFile(MIGRATE_FILE_NAME),
      "export const steps = { fill: { run: async () => {} } };",
    );
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    expect(fs.readFileSync(result.testPath!, "utf-8")).toContain(
      'const { steps } = await import("./migrate");',
    );
  });

  test("scaffolds the test against main when the existing script exports main", async () => {
    setupMigration();
    writeMigrateFile(testDir, 1);
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    expect(fs.readFileSync(result.testPath!, "utf-8")).toContain(
      'const { main } = await import("./migrate");',
    );
  });

  test("pins the unit test scaffold to the date default recorded while adding the script", async () => {
    setupMigration();

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      modes: { dateDefault: "temporal" },
    });

    expect(fs.readFileSync(result.testPath!, "utf-8")).toContain(
      'applyDateRepresentation("temporal")',
    );
  });

  test("adds only the test when migrate.ts already exists and withTest is set", async () => {
    setupMigration();
    writeMigrateFile(testDir, 1);
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
    const scriptBefore = fs.readFileSync(migrationFile(MIGRATE_FILE_NAME), "utf-8");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    expect(result.migratePath).toBeUndefined();
    expect(result.dbTypesPath).toBeUndefined();
    expect(result.testPath).toBe(migrationFile(MIGRATE_TEST_FILE_NAME));
    expect(fs.readFileSync(migrationFile(MIGRATE_FILE_NAME), "utf-8")).toBe(scriptBefore);
  });

  test("throws when migrate.ts exists and withTest is not set", async () => {
    setupMigration();
    writeMigrateFile(testDir, 1);

    await expect(
      addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 }),
    ).rejects.toThrow(/already exists/);
  });

  test("leaves db.ts unchanged when adding only the test", async () => {
    setupMigration();
    writeMigrateFile(testDir, 1);
    const dbTypes = "export interface Database {\n  User: {\n    id: string;\n  };\n}\n";
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), dbTypes);

    await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    expect(fs.readFileSync(migrationFile(DB_TYPES_FILE_NAME), "utf-8")).toBe(dbTypes);
  });

  test("throws when db.ts is missing in test-only mode", async () => {
    setupMigration();
    writeMigrateFile(testDir, 1);

    await expect(
      addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1, withTest: true }),
    ).rejects.toMatchObject({
      code: "GENERATED_TYPES_NOT_FOUND",
      suggestion: expect.stringContaining("restore db.ts"),
    });
  });

  test("throws when diff.json does not exist", async () => {
    await expect(
      addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 }),
    ).rejects.toThrow(/not found/);
  });

  test("clears a recorded script skip when creating the script", async () => {
    setupMigration({
      hasBreakingChanges: true,
      requiresMigrationScript: true,
      scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
    });

    await addMigrationScriptFiles({ migrationsDir: testDir, migrationNumber: 1 });

    const raw = JSON.parse(fs.readFileSync(migrationFile(DIFF_FILE_NAME), "utf-8")) as Record<
      string,
      unknown
    >;
    expect(raw).not.toHaveProperty("scriptSkipped");
  });

  test("clears a stale skip record and adds the test when migrate.ts exists with withTest", async () => {
    setupMigration({
      hasBreakingChanges: true,
      requiresMigrationScript: true,
      scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
    });
    writeMigrateFile(testDir, 1);
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
    });

    expect(result.clearedScriptSkip).toBe(true);
    expect(result.testPath).toBe(migrationFile(MIGRATE_TEST_FILE_NAME));
    expect(loadDiff(migrationFile(DIFF_FILE_NAME)).scriptSkipped).toBeUndefined();
  });

  test("clears a stale skip record instead of failing when every requested file exists", async () => {
    setupMigration({
      hasBreakingChanges: true,
      requiresMigrationScript: true,
      scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
    });
    writeMigrateFile(testDir, 1);
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
    fs.writeFileSync(migrationFile(DB_PGLITE_SCHEMA_FILE_NAME), "// existing schema");
    fs.writeFileSync(migrationFile(MIGRATE_TEST_FILE_NAME), "// existing unit test");
    fs.writeFileSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME), "// existing pglite test");

    const result = await addMigrationScriptFiles({
      migrationsDir: testDir,
      migrationNumber: 1,
      withTest: true,
      pgliteAvailable: true,
    });

    expect(result).toEqual({ clearedScriptSkip: true, pgliteTestRequested: false });
    expect(loadDiff(migrationFile(DIFF_FILE_NAME)).scriptSkipped).toBeUndefined();
  });
});

describe("resolveTargetNamespace", () => {
  test("lists the namespaces to choose from when several have migrations", () => {
    expect(() =>
      resolveTargetNamespace([
        { namespace: "tailordb", migrationsDir: "/work/app/migrations/tailordb" },
        { namespace: "analyticsdb", migrationsDir: "/work/app/migrations/analyticsdb" },
      ]),
    ).toThrow(
      expect.objectContaining({
        code: "MIGRATION_NAMESPACE_REQUIRED",
        context: { namespaces: ["tailordb", "analyticsdb"] },
      }),
    );
  });
});

describe("isPgliteAvailable", () => {
  test("resolves the package from a project that installs it", () => {
    expect(isPgliteAvailable(path.join(import.meta.dirname, "migrations"))).toBe(true);
  });

  test("is false outside any project", () => {
    using tmp = tempDir("no-pglite-");
    expect(isPgliteAvailable(tmp.dir)).toBe(false);
  });
});

describe("markMigrationScriptSkipped", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = tempDirForTest(".migrate-script-test-", { parent: import.meta.dirname });
  });

  test("writes scriptSkipped with reason and timestamp into diff.json", () => {
    const diffPath = writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
    );

    markMigrationScriptSkipped({
      migrationsDir: testDir,
      migrationNumber: 1,
      reason: "no data yet, safe to skip",
    });

    const diff = loadDiff(diffPath);
    expect(diff.scriptSkipped).toBeDefined();
    expect(diff.scriptSkipped!.reason).toBe("no data yet, safe to skip");
    expect(new Date(diff.scriptSkipped!.acknowledgedAt).getTime()).not.toBeNaN();
  });

  test("rejects a whitespace-only skip reason", () => {
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
    );

    expect(() =>
      markMigrationScriptSkipped({ migrationsDir: testDir, migrationNumber: 1, reason: "   " }),
    ).toThrow(/reason/i);
  });

  test("preserves existing diff contents", () => {
    const original = createMockMigrationDiff({
      hasBreakingChanges: true,
      requiresMigrationScript: true,
      breakingChanges: [{ tableName: "User", fieldName: "email", reason: "Unique constraint" }],
      description: "add unique email",
    });
    const diffPath = writeDiffFile(testDir, 1, original);

    markMigrationScriptSkipped({ migrationsDir: testDir, migrationNumber: 1, reason: "no data" });

    const diff = loadDiff(diffPath);
    expect(diff.breakingChanges).toEqual(original.breakingChanges);
    expect(diff.description).toBe("add unique email");
    expect(diff.requiresMigrationScript).toBe(true);
  });

  test("throws when migrate.ts exists", () => {
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
    );
    writeMigrateFile(testDir, 1);

    expect(() =>
      markMigrationScriptSkipped({ migrationsDir: testDir, migrationNumber: 1, reason: "skip" }),
    ).toThrow(/migrate\.ts/);
  });

  test("throws when the migration does not require a script", () => {
    writeDiffFile(testDir, 1, createMockMigrationDiff());

    expect(() =>
      markMigrationScriptSkipped({ migrationsDir: testDir, migrationNumber: 1, reason: "skip" }),
    ).toThrow(/does not require a migration script/);
  });

  test("accepts a warning-tier migration that does not require a script", () => {
    const diffPath = writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasWarnings: true,
        warnings: [{ tableName: "User", fieldName: "email", reason: "Field removed" }],
      }),
    );

    markMigrationScriptSkipped({
      migrationsDir: testDir,
      migrationNumber: 1,
      reason: "column no longer needed, data can be dropped",
    });

    const diff = loadDiff(diffPath);
    expect(diff.scriptSkipped?.reason).toBe("column no longer needed, data can be dropped");
  });

  test("throws when a skip is already recorded", () => {
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasBreakingChanges: true,
        requiresMigrationScript: true,
        scriptSkipped: { reason: "earlier", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );

    expect(() =>
      markMigrationScriptSkipped({ migrationsDir: testDir, migrationNumber: 1, reason: "again" }),
    ).toThrow(/already/);
  });

  test("throws when diff.json does not exist", () => {
    expect(() =>
      markMigrationScriptSkipped({ migrationsDir: testDir, migrationNumber: 1, reason: "skip" }),
    ).toThrow(/not found/);
  });

  test("clears a stale skip acknowledgment while preserving other diff fields", () => {
    const diffPath = writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasBreakingChanges: true,
        requiresMigrationScript: true,
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );
    const raw = JSON.parse(fs.readFileSync(diffPath, "utf-8")) as Record<string, unknown>;
    raw.futureField = "preserve-me";
    fs.writeFileSync(diffPath, JSON.stringify(raw, null, 2));

    clearMigrationScriptSkipped(diffPath);

    const cleared = JSON.parse(fs.readFileSync(diffPath, "utf-8")) as Record<string, unknown>;
    expect(cleared).not.toHaveProperty("scriptSkipped");
    expect(cleared.futureField).toBe("preserve-me");
  });
});

describe("script command with an existing migrate.ts", () => {
  let testDir: string;

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    testDir = tempDirForTest(".migrate-script-command-", { parent: import.meta.dirname });
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        path: path.join(path.dirname(testDir), "tailor.config.ts"),
        db: { tailordb: { migration: { directory: testDir } } },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("clears a stale skip record instead of failing", async () => {
    const diffPath = writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasBreakingChanges: true,
        requiresMigrationScript: true,
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );
    writeMigrateFile(testDir, 1);
    const migratePath = path.join(testDir, "0001", MIGRATE_FILE_NAME);
    const migrateContent = fs.readFileSync(migratePath, "utf-8");

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    expect(loadDiff(diffPath).scriptSkipped).toBeUndefined();
    expect(fs.readFileSync(migratePath, "utf-8")).toBe(migrateContent);
  });

  test("explains why the PGlite test is missing when only it was requested after clearing a stale skip record", async () => {
    const stderr: string[] = [];
    vi.mocked(process.stderr.write).mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    writeInexpressibleInitialSchema(testDir);
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );
    writeMigrateFile(testDir, 1);
    const migDir = path.join(testDir, formatMigrationNumber(1));
    fs.writeFileSync(path.join(migDir, DB_TYPES_FILE_NAME), "export interface Database {}\n");
    fs.writeFileSync(path.join(migDir, MIGRATE_TEST_FILE_NAME), "// existing unit test");
    installPglite(testDir);

    const result = await runCommand(scriptCommand, ["0001", "--with-test"]);

    expect(result.success).toBe(true);
    expect(stderr.join("")).toMatch(/PGlite schema skipped/);
    expect(stderr.join("")).toMatch(/PGlite test skipped/);
    expect(stderr.join("")).not.toMatch(/Added no files/);
  });

  test("warns about the db.pglite.ts it could not restore after clearing a stale skip record without PGlite installed", async () => {
    using project = tempDir("script-no-pglite-");
    const projectDir = project.dir;
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        path: path.join(projectDir, "tailor.config.ts"),
        db: { tailordb: { migration: { directory: projectDir } } },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
    writeInexpressibleInitialSchema(projectDir);
    writeDiffFile(
      projectDir,
      1,
      createMockMigrationDiff({
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );
    writeMigrateFile(projectDir, 1);
    const migDir = path.join(projectDir, formatMigrationNumber(1));
    fs.writeFileSync(path.join(migDir, DB_TYPES_FILE_NAME), "export interface Database {}\n");
    fs.writeFileSync(path.join(migDir, MIGRATE_TEST_FILE_NAME), "// existing unit test");
    using stderr = captureStderr();

    const result = await runCommand(scriptCommand, ["0001", "--with-test"]);

    expect(result.success).toBe(true);
    expect(stderr.output).toContain("Cleared the stale script skip record");
    expect(stderr.output).toContain("PGlite schema skipped: ");
    expect(stderr.output).not.toContain("Migration script: ");
  });

  test("still rejects when no skip record exists", async () => {
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
    );
    writeMigrateFile(testDir, 1);

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/already exists/);
  });
});

describe("script command results", () => {
  let testDir: string;

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("EDITOR", "");
    vi.stubEnv("VISUAL", "");
    testDir = tempDirForTest(".migrate-script-json-", { parent: import.meta.dirname });
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        path: path.join(path.dirname(testDir), "tailor.config.ts"),
        db: { tailordb: { migration: { directory: testDir } } },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function migrationFile(name: string): string {
    return path.join(testDir, formatMigrationNumber(1), name);
  }

  test("prints the created script files", async () => {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      namespace: "tailordb",
      migrationNumber: 1,
      migratePath: migrationFile(MIGRATE_FILE_NAME),
      dbTypesPath: migrationFile(DB_TYPES_FILE_NAME),
      pgliteSchemaPath: migrationFile(DB_PGLITE_SCHEMA_FILE_NAME),
      pgliteSchemaError: null,
      testPath: null,
      pgliteTestPath: null,
      clearedScriptSkip: false,
    });
  });

  test.each([
    { outcome: "does not open", terminal: "without an interactive terminal", interactive: false },
    { outcome: "opens", terminal: "in an interactive terminal", interactive: true },
  ])("$outcome the configured editor $terminal", async ({ interactive }) => {
    vi.stubEnv("EDITOR", "true");
    vi.mocked(canPrompt).mockReturnValueOnce(interactive);
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([chunk]) => String(chunk))
      .join("");
    expect(stderr.includes("Opening migrate.ts")).toBe(interactive);
  });

  test("creates migrate.ts as steps and records the configured runtime modes", async () => {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));
    const loaded = await loadConfigFile();
    Object.assign(configOf(loaded), { defaultDateRepresentation: "temporal" });
    Object.assign(loaded, {
      plugins: [kyselyTypePlugin({ contentMapper: true, temporal: true, decimal: true })],
    });

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    expect(analyzeMigrationScript(migrationFile(MIGRATE_FILE_NAME)).kind).toBe("steps");
    expect(loadDiff(migrationFile(DIFF_FILE_NAME))).toMatchObject({
      temporal: true,
      decimal: true,
      dateRepresentation: "temporal",
    });
  });

  test("has no flag to choose the form of the script", async () => {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));

    const result = await runCommand(scriptCommand, ["0001", "--main"]);

    expect(result.success).toBe(false);
    expect(fs.existsSync(migrationFile(MIGRATE_FILE_NAME))).toBe(false);
  });

  test("reports the recorded script skip that creating the script removed", async () => {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasBreakingChanges: true,
        requiresMigrationScript: true,
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toMatchObject({
      changed: true,
      migratePath: migrationFile(MIGRATE_FILE_NAME),
      clearedScriptSkip: true,
    });
  });

  test("keeps the added-script summary when creating the script removes a recorded skip", async () => {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasBreakingChanges: true,
        requiresMigrationScript: true,
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([chunk]) => String(chunk))
      .join("");
    expect(stderr).toContain("Added migration script for migration");
    expect(stderr).not.toContain("Cleared the stale script skip record");
  });

  test("does not open the configured editor under JSON output", async () => {
    vi.stubEnv("EDITOR", "true");
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));
    using _json = jsonMode();
    using _stdout = captureStdout();

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([chunk]) => String(chunk))
      .join("");
    expect(stderr).not.toContain("Opening migrate.ts");
  });

  test("prints the recorded script skip", async () => {
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
    );
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(scriptCommand, [
      "0001",
      "--no-script",
      "--reason",
      "no rows yet",
    ]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      namespace: "tailordb",
      migrationNumber: 1,
      scriptSkipped: { reason: "no rows yet", acknowledgedAt: expect.any(String) },
      diffPath: migrationFile(DIFF_FILE_NAME),
    });
  });

  test("reports why db.pglite.ts could not be generated", async () => {
    writeInexpressibleInitialSchema(testDir);
    writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toMatchObject({
      changed: true,
      migratePath: migrationFile(MIGRATE_FILE_NAME),
      pgliteSchemaPath: null,
      pgliteSchemaError: expect.stringMatching(/"User"\."code"/),
    });
  });

  test("prints a cleared stale skip record", async () => {
    writeDiffFile(
      testDir,
      1,
      createMockMigrationDiff({
        hasBreakingChanges: true,
        requiresMigrationScript: true,
        scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
      }),
    );
    writeMigrateFile(testDir, 1);
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(scriptCommand, ["0001"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toMatchObject({
      changed: true,
      migratePath: null,
      clearedScriptSkip: true,
    });
  });

  test("reports a restored db.pglite.ts when the tests already exist", async () => {
    writeInitialSchema(testDir, { User: snapshotType("User") });
    writeDiffFile(testDir, 1, createMockMigrationDiff());
    writeMigrateFile(testDir, 1);
    fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
    fs.writeFileSync(migrationFile(MIGRATE_TEST_FILE_NAME), "// existing unit test");
    fs.writeFileSync(migrationFile(MIGRATE_PGLITE_TEST_FILE_NAME), "// existing pglite test");
    installPglite(testDir);
    using _json = jsonMode();
    using stdout = captureStdout();
    using stderr = captureStderr();

    const result = await runCommand(scriptCommand, ["0001", "--with-test"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      namespace: "tailordb",
      migrationNumber: 1,
      migratePath: null,
      dbTypesPath: null,
      pgliteSchemaPath: migrationFile(DB_PGLITE_SCHEMA_FILE_NAME),
      pgliteSchemaError: null,
      testPath: null,
      pgliteTestPath: null,
      clearedScriptSkip: false,
    });
    expect(stderr.output).toContain("Added PGlite schema");
  });

  test.each([
    {
      missing: "db.pglite.ts",
      existing: [MIGRATE_TEST_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
      expected: "PGlite schema: ",
    },
    {
      missing: "migrate.test.ts",
      existing: [DB_PGLITE_SCHEMA_FILE_NAME, MIGRATE_PGLITE_TEST_FILE_NAME],
      expected: "Migration test: ",
    },
    {
      missing: "migrate.pglite.test.ts",
      existing: [DB_PGLITE_SCHEMA_FILE_NAME, MIGRATE_TEST_FILE_NAME],
      expected: "PGlite test: ",
    },
  ])(
    "reports the added $missing after clearing a stale skip record",
    async ({ existing, expected }) => {
      writeInitialSchema(testDir, { User: snapshotType("User") });
      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({
          hasBreakingChanges: true,
          requiresMigrationScript: true,
          scriptSkipped: { reason: "no data", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
        }),
      );
      writeMigrateFile(testDir, 1);
      fs.writeFileSync(migrationFile(DB_TYPES_FILE_NAME), "export interface Database {}\n");
      for (const file of existing) fs.writeFileSync(migrationFile(file), "// existing");
      installPglite(testDir);
      using stderr = captureStderr();

      const result = await runCommand(scriptCommand, ["0001", "--with-test"]);

      expect(result.success).toBe(true);
      expect(stderr.output).toContain("Cleared the stale script skip record");
      expect(stderr.output).toContain(expected);
      expect(stderr.output).not.toContain("Migration script: ");
    },
  );
});
