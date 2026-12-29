import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { resolveTSConfig } from "pkg-types";
import { describe, expect, test, aroundEach, aroundAll, vi } from "vitest";
import { importBundleMain } from "#/cli/test-helpers/consumer-project";
import {
  bundleMigrationScript,
  bundleMigrationScriptOfAnyForm,
  bundleMigrationSteps,
  bundleSingleStepMigration,
} from "./bundler";
import type * as pkgTypes from "pkg-types";

type PkgTypesModule = typeof pkgTypes;

vi.mock("pkg-types", async (importOriginal) => {
  const original = await importOriginal<PkgTypesModule>();
  return { ...original, resolveTSConfig: vi.fn(async () => undefined) };
});

const DB_TS = `export type Transaction = any;\n`;
const DB_TS_WITH_CONTEXT = `${DB_TS}export type MigrationContext = { env: Record<string, string | number | boolean> };\n`;

interface RuntimeRecord {
  sql: string[];
  jobs: { name: string; args: unknown }[];
  clientOptions: unknown[];
}

/**
 * Import a bundle with stand-ins for the platform globals.
 * @param dir - Directory to write the bundle to
 * @param code - Bundled code
 * @returns The bundle's `main` and what it did against the stand-ins
 */
async function importWithStandIns(dir: string, code: string) {
  const record: RuntimeRecord = { sql: [], jobs: [], clientOptions: [] };
  const globals = globalThis as Record<string, unknown>;
  globals.tailordb = {
    Client: class {
      constructor(options: unknown) {
        record.clientOptions.push(options);
      }
      async connect() {}
      async end() {}
      async queryObject(sql: string) {
        record.sql.push(sql);
        const isSelect = sql.startsWith("select");
        return {
          rows: isSelect ? [{ price: "1.50" }] : [],
          fields: isSelect ? [{ name: "price", typeName: "numeric" }] : [],
          command: "SELECT",
        };
      }
    },
  };
  globals.tailor = {
    workflow: {
      execJobFunction: (name: string, args: unknown) => {
        record.jobs.push({ name, args });
        return args;
      },
    },
  };
  globals.__migrationEvents = [];

  const main = await importBundleMain({ dir, code });
  return { main, record };
}

describe("migration-bundler", () => {
  let testDir: string;

  aroundAll(async (runSuite) => {
    await runSuite();
    // Clean up environment variable
    delete process.env.TAILOR_BUILD_OUTPUT_DIR;
  });

  aroundEach(async (runTest) => {
    testDir = tempDirForTest(".migrate-bundler-", { parent: import.meta.dirname });
    // Set TAILOR_BUILD_OUTPUT_DIR to testDir so bundled output goes into test directory
    process.env.TAILOR_BUILD_OUTPUT_DIR = testDir;
    await runTest();
  });

  type WriteMigrationOptions = { withContext?: boolean };

  function writeMigration(body: string, options: WriteMigrationOptions = {}): string {
    const { withContext = false } = options;
    const scriptPath = path.join(testDir, "migrate.ts");
    const signature = withContext
      ? "main(trx: Transaction, { env }: MigrationContext): Promise<void>"
      : "main(trx: Transaction): Promise<void>";
    fs.writeFileSync(
      scriptPath,
      `import type { Transaction${withContext ? ", MigrationContext" : ""} } from "./db";\nexport async function ${signature} {\n${body}\n}\n`,
    );
    fs.writeFileSync(path.join(testDir, "db.ts"), withContext ? DB_TS_WITH_CONTEXT : DB_TS);
    return scriptPath;
  }

  describe("bundleMigrationScript", () => {
    test("rejects a Node built-in only when the script uses it", async () => {
      const scriptPath = writeMigration("  await trx.run(id(1));");
      const script = `import { id, read } from "./dep";\n${fs.readFileSync(scriptPath, "utf8")}`;
      fs.writeFileSync(
        path.join(testDir, "dep.ts"),
        `import * as fs from "node:fs";\nexport const read = () => fs.readFileSync("a");\nexport const id = (value: number) => value;\n`,
      );

      fs.writeFileSync(scriptPath, script);
      const { bundledCode } = await bundleMigrationScript(scriptPath, "test-namespace", 5);
      expect(bundledCode).not.toContain("node:fs");

      fs.writeFileSync(scriptPath, script.replace("id(1)", "read()"));
      await expect(bundleMigrationScript(scriptPath, "test-namespace", 6)).rejects.toThrow(
        /Could not resolve "node:fs"/,
      );
    });

    test("returns correct namespace and migration number", async () => {
      const scriptPath = writeMigration("  // Migration logic");
      const result = await bundleMigrationScript(scriptPath, "test-namespace", 5);

      expect(result.namespace).toBe("test-namespace");
      expect(result.migrationNumber).toBe(5);
      expect(typeof result.bundledCode).toBe("string");
    });

    test("resolves tsconfig from baseDir, defaulting to the migration script's directory", async () => {
      vi.mocked(resolveTSConfig).mockClear();
      const scriptPath = writeMigration("  // Migration logic");
      await bundleMigrationScript(scriptPath, "test-namespace", 6);

      expect(resolveTSConfig).toHaveBeenCalledWith(path.dirname(scriptPath));

      vi.mocked(resolveTSConfig).mockClear();
      await bundleMigrationScript(scriptPath, "test-namespace", 7, {}, __dirname);

      expect(resolveTSConfig).toHaveBeenCalledWith(__dirname);
    });

    test("bundles migration script with getDB function", async () => {
      const scriptPath = writeMigration('  await trx.selectFrom("User").selectAll().execute();');
      const result = await bundleMigrationScript(scriptPath, "my-namespace", 1);

      // Bundled code should contain getDB function
      expect(result.bundledCode).toContain("getDB");
      expect(result.bundledCode).toContain("Kysely");
      expect(result.bundledCode).toContain("TailordbDialect");
    });

    test("wraps migration in transaction", async () => {
      const scriptPath = writeMigration("  // Simple migration");
      const result = await bundleMigrationScript(scriptPath, "tailordb", 2);

      // Bundled code should wrap migration in transaction
      expect(result.bundledCode).toContain("transaction()");
      expect(result.bundledCode).toContain("execute");
    });

    test("exports the server-side entry point", async () => {
      const scriptPath = writeMigration("  // Migration");
      const result = await bundleMigrationScript(scriptPath, "tailordb", 1);

      // Should have exported main function
      expect(result.bundledCode).toContain("export");
      expect(result.bundledCode).toContain("main");
    });

    test("returns success object from main function", async () => {
      const scriptPath = writeMigration("  // Migration");
      const result = await bundleMigrationScript(scriptPath, "tailordb", 1);

      // Should return success object
      expect(result.bundledCode).toContain("success");
    });

    test("uses correct namespace in getDB call", async () => {
      const scriptPath = writeMigration("  // Migration");
      const result = await bundleMigrationScript(scriptPath, "custom-namespace", 1);

      // getDB should be called with the correct namespace
      expect(result.bundledCode).toContain('"custom-namespace"');
    });

    test("handles migration with complex logic", async () => {
      const scriptPath = path.join(testDir, "migrate.ts");
      fs.writeFileSync(
        scriptPath,
        `
import type { Transaction } from "./db";

async function helperFunction(trx: Transaction, value: string): Promise<void> {
  await trx.updateTable("User").set({ status: value }).execute();
}

export async function main(trx: Transaction): Promise<void> {
  await helperFunction(trx, "ACTIVE");
  await trx
    .insertInto("Log")
    .values({ message: "Migration completed" })
    .execute();
}
`,
      );
      fs.writeFileSync(path.join(testDir, "db.ts"), DB_TS);

      const result = await bundleMigrationScript(scriptPath, "tailordb", 3);

      // Should bundle successfully
      expect(result.bundledCode).toBeDefined();
      expect(result.bundledCode.length).toBeGreaterThan(0);
    });

    test("injects env into the migration context", async () => {
      const scriptPath = writeMigration(
        '  await trx.updateTable("User").set({ stage: env.ENVIRONMENT }).execute();',
        { withContext: true },
      );
      const result = await bundleMigrationScript(scriptPath, "tailordb", 7, {
        ENVIRONMENT: "staging",
        RETRIES: 3,
      });

      // The serialized env is inlined and forwarded into the migration's main()
      expect(result.bundledCode).toContain("staging");
      expect(result.bundledCode).toContain("ENVIRONMENT");
      expect(result.bundledCode).toContain("env");
    });

    test("injects an empty env object when none is provided", async () => {
      const scriptPath = writeMigration("");
      const result = await bundleMigrationScript(scriptPath, "tailordb", 8);

      // The wrapper always defines and forwards an env binding
      expect(result.bundledCode).toContain("env");
    });

    test("passes temporal: false to tailordb.Client by default", async () => {
      const scriptPath = writeMigration("  // Migration");
      const result = await bundleMigrationScript(scriptPath, "tailordb", 9);

      expect(result.bundledCode).toContain("temporal: false");
    });

    test("passes temporal: true to tailordb.Client when requested", async () => {
      const scriptPath = writeMigration("  // Migration");
      const result = await bundleMigrationScript(scriptPath, "tailordb", 10, {}, undefined, {
        temporal: true,
      });

      expect(result.bundledCode).toContain("temporal: true");
    });

    test("bundles decimal.js only for a migration recorded as decimal", async () => {
      const scriptPath = writeMigration("  // Migration");

      const plain = await bundleMigrationScript(scriptPath, "tailordb", 12);
      const decimal = await bundleMigrationScript(scriptPath, "tailordb", 13, {}, undefined, {
        decimal: true,
      });

      expect(plain.bundledCode).not.toContain("DecimalError");
      expect(decimal.bundledCode).toContain("DecimalError");
    });

    test("folds the configured date default into the migration bundle", async () => {
      const scriptPath = writeMigration(
        '  await trx.updateTable("User").set({ stage: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT }).execute();',
      );
      const result = await bundleMigrationScript(
        scriptPath,
        "tailordb",
        11,
        {},
        undefined,
        {},
        "temporal",
      );

      expect(result.bundledCode).toMatch(/["'`]temporal["'`]/);
    });
  });
});

describe("bundleMigrationSteps", () => {
  let testDir: string;

  aroundAll(async (runSuite) => {
    await runSuite();
    delete process.env.TAILOR_BUILD_OUTPUT_DIR;
  });

  aroundEach(async (runTest) => {
    testDir = tempDirForTest(".migrate-bundler-steps-", { parent: import.meta.dirname });
    process.env.TAILOR_BUILD_OUTPUT_DIR = testDir;
    await runTest();
  });

  /**
   * Bundle a steps script and import it with stand-ins for the platform globals.
   * @param stepsSource - Source of the `steps` object literal
   * @param temporal - Temporal mode to bundle the steps with
   * @param skipSteps - Steps the bundle's runner reports as skipped
   * @param decimal - Whether to bundle the steps with Decimal values
   * @returns The bundle's `main` and what it did against the stand-ins
   */
  async function loadStepsBundle(
    stepsSource: string,
    temporal?: boolean,
    skipSteps?: readonly string[],
    decimal?: boolean,
  ) {
    const scriptPath = path.join(testDir, "migrate.ts");
    fs.writeFileSync(
      scriptPath,
      `import type { Transaction, MigrationContext } from "./db";\nexport const steps = ${stepsSource};\n`,
    );
    fs.writeFileSync(path.join(testDir, "db.ts"), DB_TS_WITH_CONTEXT);

    const result = await bundleMigrationSteps({
      sourceFile: scriptPath,
      namespace: "main-db",
      migrationNumber: 3,
      env: { STAGE: "test" },
      order: ["first", "second"],
      runnerJobFunctionName: "runner-job",
      temporal,
      decimal,
      skipSteps,
    });

    return importWithStandIns(testDir, result.bundledCode);
  }

  const STEPS = `{
    second: {
      dependsOn: ["first"],
      run: async (trx: Transaction, { env }: MigrationContext) => {
        (globalThis as any).__migrationEvents.push(["second", env.STAGE]);
        await trx.selectFrom("User").selectAll().execute();
      },
    },
    first: {
      run: async () => {
        (globalThis as any).__migrationEvents.push(["first"]);
      },
    },
  }`;

  test("orchestrates every step as a runner job in the given order", async () => {
    const { main, record } = await loadStepsBundle(STEPS);

    await expect(main({})).resolves.toEqual({ success: true });

    expect(record.jobs).toEqual([
      { name: "runner-job", args: { step: "first" } },
      { name: "runner-job", args: { step: "second" } },
    ]);
    expect(record.sql).toEqual([]);
  });

  test("runs one step inside its own transaction with the injected env", async () => {
    const { main, record } = await loadStepsBundle(STEPS);

    await expect(main({ step: "second" })).resolves.toEqual({ step: "second" });

    expect((globalThis as Record<string, unknown>).__migrationEvents).toEqual([["second", "test"]]);
    expect(record.sql).toEqual(["begin", 'select * from "User"', "commit"]);
    expect(record.jobs).toEqual([]);
  });

  test("connects in Date mode by default", async () => {
    const { main, record } = await loadStepsBundle(STEPS);

    await main({ step: "second" });

    expect(record.clientOptions).toEqual([{ namespace: "main-db", temporal: false }]);
  });

  test("connects in Temporal mode when requested", async () => {
    const { main, record } = await loadStepsBundle(STEPS, true);

    await main({ step: "second" });

    expect(record.clientOptions).toEqual([{ namespace: "main-db", temporal: true }]);
  });

  describe("decimal", () => {
    const READ_PRICE = `{
      first: {
        run: async (trx: Transaction) => {
          const rows = await trx.selectFrom("User").selectAll().execute();
          const price = (rows[0] as any).price;
          (globalThis as any).__migrationEvents.push([price?.constructor?.name, String(price)]);
        },
      },
    }`;

    test("reads numeric columns as Decimal when the migration is recorded as decimal", async () => {
      const { main } = await loadStepsBundle(READ_PRICE, undefined, undefined, true);

      await main({ step: "first" });

      expect((globalThis as Record<string, unknown>).__migrationEvents).toEqual([
        ["Decimal", "1.5"],
      ]);
    });

    test("leaves numeric columns as strings when the migration is not recorded as decimal", async () => {
      const { main } = await loadStepsBundle(READ_PRICE);

      await main({ step: "first" });

      expect((globalThis as Record<string, unknown>).__migrationEvents).toEqual([
        ["String", "1.50"],
      ]);
    });

    test("keeps the Temporal setting when both are recorded", async () => {
      const { main, record } = await loadStepsBundle(READ_PRICE, true, undefined, true);

      await main({ step: "first" });

      expect(record.clientOptions).toEqual([{ namespace: "main-db", temporal: true }]);
    });
  });

  test("folds the recorded date default into the steps bundle", async () => {
    const scriptPath = path.join(testDir, "migrate.ts");
    fs.writeFileSync(
      scriptPath,
      `import type { Transaction } from "./db";\nexport const steps = { first: { run: async (trx: Transaction) => { await trx.updateTable("User").set({ stage: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT }).execute(); } } };\n`,
    );
    fs.writeFileSync(path.join(testDir, "db.ts"), DB_TS_WITH_CONTEXT);

    const result = await bundleMigrationSteps({
      sourceFile: scriptPath,
      namespace: "main-db",
      migrationNumber: 3,
      env: {},
      order: ["first"],
      runnerJobFunctionName: "runner-job",
      dateDefault: "temporal",
    });

    expect(result.bundledCode).not.toContain("__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT");
    expect(result.bundledCode).toMatch(/["'`]temporal["'`]/);
  });

  test("rolls back the step's transaction when it throws", async () => {
    const { main, record } = await loadStepsBundle(`{
      first: { run: async () => { throw new Error("boom"); } },
      second: { run: async () => {} },
    }`);

    await expect(main({ step: "first" })).rejects.toThrow("boom");
    expect(record.sql).toEqual(["begin", "rollback"]);
  });

  test("reports a skipped step as skipped without opening a transaction or running it", async () => {
    const { main, record } = await loadStepsBundle(STEPS, undefined, ["first"]);

    await expect(main({ step: "first" })).resolves.toEqual({ step: "first", skipped: true });

    expect((globalThis as Record<string, unknown>).__migrationEvents).toEqual([]);
    expect(record.sql).toEqual([]);
  });

  test("still runs the steps that are not skipped", async () => {
    const { main, record } = await loadStepsBundle(STEPS, undefined, ["first"]);

    await expect(main({ step: "second" })).resolves.toEqual({ step: "second" });

    expect(record.sql).toEqual(["begin", 'select * from "User"', "commit"]);
  });

  test("keeps starting a runner job for every planned step when some are skipped", async () => {
    const { main, record } = await loadStepsBundle(STEPS, undefined, ["first"]);

    await main({});

    expect(record.jobs).toEqual([
      { name: "runner-job", args: { step: "first" } },
      { name: "runner-job", args: { step: "second" } },
    ]);
  });

  test("rejects a step name outside the planned order", async () => {
    const { main, record } = await loadStepsBundle(STEPS);

    await expect(main({ step: "toString" })).rejects.toThrow('Unknown migration step "toString"');
    expect(record.sql).toEqual([]);
  });
});

describe("bundleSingleStepMigration", () => {
  let testDir: string;

  aroundAll(async (runSuite) => {
    await runSuite();
    delete process.env.TAILOR_BUILD_OUTPUT_DIR;
  });

  aroundEach(async (runTest) => {
    testDir = tempDirForTest(".migrate-bundler-single-", { parent: import.meta.dirname });
    process.env.TAILOR_BUILD_OUTPUT_DIR = testDir;
    await runTest();
  });

  /**
   * Bundle a single-step script and import it with stand-ins for the platform globals.
   * @param runBody - Body of the step's `run` function
   * @param temporal - Temporal mode to bundle the step with
   * @returns The bundle's `main` and what it did against the stand-ins
   */
  async function loadBundle(runBody: string, temporal?: boolean) {
    const scriptPath = path.join(testDir, "migrate.ts");
    fs.writeFileSync(
      scriptPath,
      `import type { Transaction, MigrationContext } from "./db";
export const steps = {
  backfill: {
    run: async (trx: Transaction, { env }: MigrationContext) => {
      ${runBody}
    },
  },
};
`,
    );
    fs.writeFileSync(path.join(testDir, "db.ts"), DB_TS_WITH_CONTEXT);

    const result = await bundleSingleStepMigration({
      sourceFile: scriptPath,
      namespace: "main-db",
      migrationNumber: 3,
      env: { STAGE: "test" },
      step: "backfill",
      temporal,
    });

    return importWithStandIns(testDir, result.bundledCode);
  }

  test("folds the recorded date default into the bundle", async () => {
    const scriptPath = path.join(testDir, "migrate.ts");
    fs.writeFileSync(
      scriptPath,
      `import type { Transaction } from "./db";\nexport const steps = { backfill: { run: async (trx: Transaction) => { await trx.updateTable("User").set({ stage: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT }).execute(); } } };\n`,
    );
    fs.writeFileSync(path.join(testDir, "db.ts"), DB_TS_WITH_CONTEXT);

    const result = await bundleSingleStepMigration({
      sourceFile: scriptPath,
      namespace: "main-db",
      migrationNumber: 3,
      env: {},
      step: "backfill",
      dateDefault: "temporal",
    });

    expect(result.bundledCode).not.toContain("__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT");
    expect(result.bundledCode).toMatch(/["'`]temporal["'`]/);
  });

  test("runs the step in one transaction with the injected env, without starting a runner job", async () => {
    const { main, record } = await loadBundle(`
      (globalThis as any).__migrationEvents.push(env.STAGE);
      await trx.selectFrom("User").selectAll().execute();
    `);

    await expect(main(undefined)).resolves.toEqual({ success: true });

    expect((globalThis as Record<string, unknown>).__migrationEvents).toEqual(["test"]);
    expect(record.sql).toEqual(["begin", 'select * from "User"', "commit"]);
    expect(record.jobs).toEqual([]);
  });

  test("rolls back the transaction when the step throws", async () => {
    const { main, record } = await loadBundle('throw new Error("boom");');

    await expect(main(undefined)).rejects.toThrow("boom");
    expect(record.sql).toEqual(["begin", "rollback"]);
  });

  test.each([
    { name: "Date mode by default", temporal: undefined, expected: false },
    { name: "Temporal mode when requested", temporal: true, expected: true },
  ])("connects in $name", async ({ temporal, expected }) => {
    const { main, record } = await loadBundle("", temporal);

    await main(undefined);

    expect(record.clientOptions).toEqual([{ namespace: "main-db", temporal: expected }]);
  });
});

describe("bundleMigrationScriptOfAnyForm", () => {
  let testDir: string;

  aroundAll(async (runSuite) => {
    await runSuite();
    delete process.env.TAILOR_BUILD_OUTPUT_DIR;
  });

  aroundEach(async (runTest) => {
    testDir = tempDirForTest(".migrate-bundler-any-form-", { parent: import.meta.dirname });
    process.env.TAILOR_BUILD_OUTPUT_DIR = testDir;
    await runTest();
  });

  function writeScript(source: string): string {
    const scriptPath = path.join(testDir, "migrate.ts");
    fs.writeFileSync(scriptPath, source);
    fs.writeFileSync(path.join(testDir, "db.ts"), DB_TS_WITH_CONTEXT);
    return scriptPath;
  }

  function stepsScript(steps: string): string {
    return writeScript(
      `import type { Transaction, MigrationContext } from "./db";\nexport const steps = ${steps};\n`,
    );
  }

  const events = () => (globalThis as Record<string, unknown>).__migrationEvents;

  const TWO_STEPS = `{
    second: {
      dependsOn: ["first"],
      run: async (trx: Transaction, { env }: MigrationContext) => {
        (globalThis as any).__migrationEvents.push(["second", env.STAGE]);
        await trx.selectFrom("Post").selectAll().execute();
      },
    },
    first: {
      run: async (trx: Transaction) => {
        (globalThis as any).__migrationEvents.push("first");
        await trx.selectFrom("User").selectAll().execute();
      },
    },
  }`;

  test("runs several steps in dependency order, each in its own transaction", async () => {
    const result = await bundleMigrationScriptOfAnyForm(stepsScript(TWO_STEPS), "main-db", 3, {
      STAGE: "test",
    });
    const { main, record } = await importWithStandIns(testDir, result.bundledCode);

    await expect(main({})).resolves.toEqual({ success: true });

    expect(result).toMatchObject({ namespace: "main-db", migrationNumber: 3 });
    expect(events()).toEqual(["first", ["second", "test"]]);
    expect(record.sql).toEqual([
      "begin",
      'select * from "User"',
      "commit",
      "begin",
      'select * from "Post"',
      "commit",
    ]);
    expect(record.jobs).toEqual([]);
  });

  test("keeps the committed steps and stops at the one that throws", async () => {
    const scriptPath = stepsScript(`{
      first: { run: async () => {} },
      second: { dependsOn: ["first"], run: async () => { throw new Error("boom"); } },
      third: {
        dependsOn: ["second"],
        run: async () => { (globalThis as any).__migrationEvents.push("third"); },
      },
    }`);
    const result = await bundleMigrationScriptOfAnyForm(scriptPath, "main-db", 3);
    const { main, record } = await importWithStandIns(testDir, result.bundledCode);

    await expect(main({})).rejects.toThrow("boom");

    expect(record.sql).toEqual(["begin", "commit", "begin", "rollback"]);
    expect(events()).toEqual([]);
  });

  test("applies the recorded column types to a steps script", async () => {
    const scriptPath = stepsScript(`{
      read: {
        run: async (trx: Transaction) => {
          const rows = await trx.selectFrom("User").selectAll().execute();
          (globalThis as any).__migrationEvents.push((rows[0] as any).price?.constructor?.name);
        },
      },
    }`);
    const result = await bundleMigrationScriptOfAnyForm(scriptPath, "main-db", 3, {}, undefined, {
      temporal: true,
      decimal: true,
    });
    const { main, record } = await importWithStandIns(testDir, result.bundledCode);

    await main({});

    expect(record.clientOptions).toEqual([{ namespace: "main-db", temporal: true }]);
    expect(events()).toEqual(["Decimal"]);
  });

  test("folds the recorded date default into a steps bundle and resolves tsconfig from baseDir", async () => {
    vi.mocked(resolveTSConfig).mockClear();
    const scriptPath = stepsScript(
      `{ first: { run: async (trx: Transaction) => { await trx.updateTable("User").set({ stage: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT }).execute(); } } }`,
    );
    const result = await bundleMigrationScriptOfAnyForm(
      scriptPath,
      "main-db",
      3,
      {},
      __dirname,
      {},
      "temporal",
    );

    expect(result.bundledCode).not.toContain("__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT");
    expect(result.bundledCode).toMatch(/["'`]temporal["'`]/);
    expect(resolveTSConfig).toHaveBeenCalledWith(__dirname);
  });

  test("bundles a main script with the same options as bundleMigrationScript", async () => {
    vi.mocked(resolveTSConfig).mockClear();
    const scriptPath = writeScript(
      'import type { Transaction, MigrationContext } from "./db";\nexport async function main(trx: Transaction, { env }: MigrationContext) {\n  await trx.updateTable("User").set({ stage: env.STAGE, date: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT }).execute();\n}\n',
    );
    const args = [
      scriptPath,
      "main-db",
      3,
      { STAGE: "test" },
      __dirname,
      { temporal: true },
      "temporal",
    ] as const;

    const anyForm = await bundleMigrationScriptOfAnyForm(...args);

    expect(resolveTSConfig).toHaveBeenCalledWith(__dirname);
    expect(anyForm).toEqual(await bundleMigrationScript(...args));
  });

  test("is what @tailor-platform/sdk/cli exports as bundleMigrationScript", async () => {
    const lib = await import("#/cli/lib");

    expect(lib.bundleMigrationScript).toBe(bundleMigrationScriptOfAnyForm);
  }, 30_000);

  test("still bundles a CommonJS script that assigns exports.main", async () => {
    const scriptPath = path.join(testDir, "migrate.cjs");
    fs.writeFileSync(
      scriptPath,
      'exports.main = async (trx) => {\n  await trx.selectFrom("User").selectAll().execute();\n};\n',
    );

    const result = await bundleMigrationScriptOfAnyForm(scriptPath, "main-db", 3);
    const { main, record } = await importWithStandIns(testDir, result.bundledCode);

    await main({});
    expect(record.sql).toEqual(["begin", 'select * from "User"', "commit"]);
  });

  const CYCLE = `import type { Transaction } from "./db";
export const steps = {
  first: { dependsOn: ["second"], run: async (trx: Transaction) => {} },
  second: { dependsOn: ["first"], run: async (trx: Transaction) => {} },
};
`;

  test.each([
    {
      problem: "steps that cannot be ordered",
      files: { "migrate.ts": CYCLE, "db.ts": DB_TS },
      message: /Invalid migration script .*migrate\.ts: Steps first, second cannot be ordered/,
    },
    {
      problem: "steps that cannot be ordered and import a missing name",
      files: {
        "migrate.ts": `import { missing } from "./db";\n${CYCLE.replace("{} }", "{ missing; } }")}`,
        "db.ts": DB_TS,
      },
      message: /Invalid migration script .*migrate\.ts: Steps first, second cannot be ordered/,
    },
    {
      problem: "steps that cannot be ordered, reached through a symlink",
      files: { "migrate.ts": CYCLE, "db.ts": DB_TS },
      throughSymlink: true,
      message: /Invalid migration script .*migrate\.ts: Steps first, second cannot be ordered/,
    },
    {
      problem: "an unresolved require",
      files: {
        "migrate.cjs": 'const x = require("./missing");\nexports.main = async () => x();\n',
      },
      message: /Could not resolve '\.\/missing'/,
    },
    {
      problem: "a missing export of an imported module",
      files: {
        "migrate.cjs": 'const { x } = require("./helper.mjs");\nexports.main = async () => x();\n',
        "helper.mjs": 'import { missing } from "./values.mjs";\nexport const x = () => missing;\n',
        "values.mjs": "export const other = 1;\n",
      },
      message: /"missing" is not exported by/,
    },
  ])("reports why a script with $problem cannot be bundled", async (row) => {
    for (const [name, source] of Object.entries(row.files)) {
      fs.writeFileSync(path.join(testDir, name), source);
    }
    let dir = testDir;
    if ("throughSymlink" in row) {
      dir = path.join(
        tempDirForTest(".migrate-bundler-link-", { parent: import.meta.dirname }),
        "link",
      );
      fs.symlinkSync(testDir, dir);
    }
    const [script = ""] = Object.keys(row.files);

    await expect(
      bundleMigrationScriptOfAnyForm(path.join(dir, script), "main-db", 3),
    ).rejects.toThrow(row.message);
  });
});
