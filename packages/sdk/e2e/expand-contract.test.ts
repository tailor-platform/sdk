/**
 * E2E coverage for converting a field type, and a single value into an array,
 * through a generated migration pair.
 *
 * Deploying successfully is not sufficient evidence that a conversion worked:
 * the platform accepts some schema changes that leave stored values unreadable
 * under the new type. Every assertion here reads the rows back.
 */

import * as fs from "node:fs";
import { describe, test, expect } from "vitest";
import {
  getMigrationFilePath,
  getMigrationFiles,
  loadDiff,
  reconstructSnapshotFromMigrations,
} from "../src/cli/commands/tailordb/migrate/snapshot";
import { CLI_BUDGET_MS, cliTestTimeout, tryCli } from "./cli";
import { mergeStepsIntoOne, MigrationWorkspace } from "./migration-workspace";

const FIRST_ID = "40000000-0000-4000-8000-000000000001";
const SECOND_ID = "40000000-0000-4000-8000-000000000002";

describe("E2E: TailorDB expand-contract field type change", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("expand");
  ws.register();

  /**
   * Locate the generated conversion script by its contents, so the assertions
   * do not depend on how many migrations the earlier steps produced.
   * @returns Path to the migration script holding the conversion
   */
  function conversionScriptPath(): string {
    for (const file of getMigrationFiles(ws.migrationsDir)) {
      if (file.type !== "diff") continue;
      const migratePath = getMigrationFilePath(ws.migrationsDir, file.number, "migrate");
      if (!fs.existsSync(migratePath)) continue;
      if (fs.readFileSync(migratePath, "utf8").includes("convertedValue")) return migratePath;
    }
    throw new Error("No generated conversion script found");
  }

  function updateTypeFile(priceType: string, tagsType: string, extraFields: string[] = []): void {
    ws.writeUserTable([`price: ${priceType}`, `tags: ${tagsType}`, ...extraFields]);
  }

  test(
    "seeds integer values under the original type",
    async ({ signal }) => {
      updateTypeFile("db.int()", "db.string()");
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      await ws.runTailorDBScript(
        `  await db
    .insertInto("User")
    .values([
      { id: "${FIRST_ID}", name: "First", email: "first@example.com", price: 1250, tags: "alpha" },
      { id: "${SECOND_ID}", name: "Second", email: "second@example.com", price: -7, tags: "beta" },
    ])
    .execute();`,
        signal,
      );

      expect(
        reconstructSnapshotFromMigrations(ws.migrationsDir)?.tables.User?.fields.price?.type,
      ).toBe("integer");
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.deploy, CLI_BUDGET_MS.script),
  );

  test(
    "rejects the type change until the conversion is requested",
    async ({ signal }) => {
      updateTypeFile("db.bool()", "db.string({ array: true })");
      const result = await ws.tryGenerate(signal);

      expect(result.ok).toBe(false);
      expect(result.output).toContain("Unsupported schema changes detected");
    },
    cliTestTimeout(CLI_BUDGET_MS.local),
  );

  test(
    "marks the generated conversion as needing review",
    async ({ signal }) => {
      await ws.runGenerate(signal, [
        "--expand-contract",
        "User.price",
        "--expand-contract",
        "User.tags",
      ]);

      const script = fs.readFileSync(conversionScriptPath(), "utf8");
      // The array conversion is mechanical, so only the price conversion asks for review.
      expect(script).toContain(`["tagsMigrate"]: convertedValue`);
      expect(script.match(/\bTODO\(/g)).toHaveLength(1);
    },
    cliTestTimeout(CLI_BUDGET_MS.local),
  );

  test(
    "reports the unreviewed conversion through migration validate",
    async ({ signal }) => {
      const result = await tryCli(
        ["tailordb", "migration", "validate", "--config", ws.createConfig()],
        { cwd: ws.tempDir, timeoutMs: CLI_BUDGET_MS.local, signal },
      );

      expect(result.ok).toBe(false);
      expect(result.output).toContain("TODO()");
    },
    cliTestTimeout(CLI_BUDGET_MS.local),
  );

  test(
    "carries the values across when the conversion is filled in",
    async ({ signal }) => {
      const migratePath = conversionScriptPath();
      const reviewed = fs
        .readFileSync(migratePath, "utf8")
        .replace(
          /const convertedValue = TODO\("[^"]*"\);/,
          "const convertedValue = row.price > 0;",
        );
      expect(reviewed).not.toMatch(/\bTODO\(/);
      fs.writeFileSync(migratePath, mergeStepsIntoOne(reviewed));

      await ws.runDeploy(signal, CLI_BUDGET_MS.migratingDeploy);
    },
    cliTestTimeout(CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "reads every row back through the new type",
    async ({ signal }) => {
      const rows = (await ws.runTailorDBScript(
        `  return await db.selectFrom("User").selectAll().orderBy("id", "asc").execute();`,
        signal,
      )) as Record<string, unknown>[];

      expect(rows).toEqual([
        expect.objectContaining({ id: FIRST_ID, price: true, tags: ["alpha"] }),
        expect.objectContaining({ id: SECOND_ID, price: false, tags: ["beta"] }),
      ]);
      for (const row of rows) {
        expect(Object.keys(row)).not.toContain("priceMigrate");
        expect(Object.keys(row)).not.toContain("tagsMigrate");
      }
    },
    cliTestTimeout(CLI_BUDGET_MS.script),
  );

  test("replays local history to the declared schema", () => {
    const replayed = reconstructSnapshotFromMigrations(ws.migrationsDir);

    expect(replayed?.tables.User?.fields.price?.type).toBe("boolean");
    expect(replayed?.tables.User?.fields.priceMigrate).toBeUndefined();
    expect(replayed?.tables.User?.fields.tags).toEqual(
      expect.objectContaining({ type: "string", array: true }),
    );
    expect(replayed?.tables.User?.fields.tagsMigrate).toBeUndefined();
  });

  test(
    "generates the next migration on top of the finished conversion",
    async ({ signal }) => {
      updateTypeFile("db.bool()", "db.string({ array: true })", [
        "note: db.string({ optional: true })",
      ]);
      await ws.runGenerate(signal);

      const latest = ws.latestMigrationNumber();
      expect(loadDiff(getMigrationFilePath(ws.migrationsDir, latest, "diff")).changes).toEqual([
        expect.objectContaining({ kind: "field_added", fieldName: "note" }),
      ]);
    },
    cliTestTimeout(CLI_BUDGET_MS.local),
  );
});
