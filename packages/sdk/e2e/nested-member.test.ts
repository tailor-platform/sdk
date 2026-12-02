/**
 * E2E coverage for renaming a member inside a nested field.
 *
 * `migration generate` must detect the removed + added member pair, record the
 * confirmed rename, and scaffold a copy script. During deploy the pre-migration
 * phase must keep the old member readable and relax the required new member so
 * the generated script can copy the values before the post-migration phase
 * drops the old member. Every assertion reads the rows back from inside a
 * migration script.
 */

import * as fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test, expect } from "vitest";
import {
  formatMigrationNumber,
  getMigrationFilePath,
  loadDiff,
} from "../src/cli/commands/tailordb/migrate/snapshot";
import { importTypeScriptFile } from "../src/cli/commands/tailordb/migrate/test-helpers/typescript-module";
import { createKyselyPGlite } from "../src/vitest/pglite-kysely";
import { CLI_BUDGET_MS, cliTestTimeout, runCli } from "./cli";
import { MigrationWorkspace } from "./migration-workspace";

const FIRST_ID = "50000000-0000-4000-8000-000000000001";
const SECOND_ID = "50000000-0000-4000-8000-000000000002";

describe("E2E: TailorDB nested member rename", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("member");
  ws.register();

  function updateTypeFile(zipMember: string, extraFields: string[] = []): void {
    ws.writeUserTable([
      `address: db.object({ city: db.string(), ${zipMember}: db.string() }, { optional: true })`,
      "addressHistory: db.object({ city: db.string(), zip: db.string() }, { array: true, optional: true })",
      ...extraFields,
    ]);
  }

  async function nestedMemberNames(): Promise<string[]> {
    const resp = await ws.client.getTailorDBType({
      workspaceId: ws.workspaceId,
      namespaceName: ws.tailordbName,
      tailordbTypeName: "User",
    });
    return Object.keys(resp.tailordbType?.schema?.fields.address?.fields ?? {}).toSorted();
  }

  test(
    "writes nested objects and arrays through the same migration on PGlite and TailorDB",
    async ({ signal }) => {
      updateTypeFile("zip");
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      // A schema change is what earns a migration to hang the seed script on.
      updateTypeFile("zip", ["seedMarker: db.string({ optional: true })"]);
      await ws.runGenerate(signal);
      const migrationNumber = ws.latestMigrationNumber();
      await runCli(
        [
          "tailordb",
          "migration",
          "script",
          formatMigrationNumber(migrationNumber),
          "--config",
          ws.createConfig(),
        ],
        { cwd: ws.tempDir, timeoutMs: CLI_BUDGET_MS.local, signal },
      );
      ws.overwriteMigrationScript(
        migrationNumber,
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  await trx
    .insertInto("User")
    .values([
      {
        id: "${FIRST_ID}",
        name: "First",
        email: "first@example.com",
        address: { city: "Tokyo", zip: "150-0001" },
        addressHistory: [{ city: "Kyoto", zip: "600-0001" }],
      },
      {
        id: "${SECOND_ID}",
        name: "Second",
        email: "second@example.com",
        address: null,
        addressHistory: null,
      },
    ])
    .execute();
  await trx.updateTable("User").set({
    address: { city: "Osaka", zip: "530-0001" },
    addressHistory: [],
  }).where("id", "=", "${SECOND_ID}").execute();
  const rows = await trx.selectFrom("User")
    .select(["id", "address", "addressHistory"]).orderBy("id").execute();
  const first = rows[0];
  const second = rows[1];
  if (rows.length !== 2 || first?.address?.city !== "Tokyo" ||
      !Array.isArray(first.addressHistory) || first.addressHistory.length !== 1 ||
      first.addressHistory[0]?.city !== "Kyoto" || second?.address?.city !== "Osaka" ||
      !Array.isArray(second.addressHistory) || second.addressHistory.length !== 0) {
    throw new Error("Nested write parity failed: " + JSON.stringify(rows));
  }
}
`,
      );
      const scriptPath = getMigrationFilePath(ws.migrationsDir, migrationNumber, "migrate");
      const schemaPath = getMigrationFilePath(ws.migrationsDir, migrationNumber, "pgliteSchema");
      const { pgliteSchema } = await importTypeScriptFile(schemaPath);
      const { main } = await importTypeScriptFile(scriptPath);
      const pglite = new PGlite();
      const db = createKyselyPGlite(pglite);
      try {
        await pglite.exec(pgliteSchema[ws.tailordbName]);
        await db.transaction().execute(main);
      } finally {
        await db.destroy();
      }
      await ws.runDeploy(signal);

      expect(await nestedMemberNames()).toEqual(["city", "zip"]);
    },
    cliTestTimeout(
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.deploy,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.deploy,
    ),
  );

  test(
    "fails on the unresolved rename candidate without --rename",
    async ({ signal }) => {
      updateTypeFile("zipCode", ["seedMarker: db.string({ optional: true })"]);
      const result = await ws.tryGenerate(signal);

      expect(result.ok).toBe(false);
      expect(result.output).toContain("Possible rename(s) detected");
      expect(result.output).toContain("User.address.zip → zipCode?");
    },
    cliTestTimeout(CLI_BUDGET_MS.local),
  );

  test(
    "records the rename and scaffolds a copy script with --rename",
    async ({ signal }) => {
      await ws.runGenerate(signal, ["--rename", "User.address.zip:zipCode"]);

      const migrationNumber = ws.latestMigrationNumber();
      const diff = loadDiff(getMigrationFilePath(ws.migrationsDir, migrationNumber, "diff"));
      expect(diff.changes).toEqual([
        expect.objectContaining({
          kind: "field_modified",
          fieldName: "address",
          memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
        }),
      ]);
      expect(diff.requiresMigrationScript).toBe(true);
      expect(diff.warnings).toEqual([]);
      const script = fs.readFileSync(
        getMigrationFilePath(ws.migrationsDir, migrationNumber, "migrate"),
        "utf-8",
      );
      expect(script).toContain('renameNestedMember(value, ["zip"], "zipCode")');
    },
    cliTestTimeout(CLI_BUDGET_MS.local),
  );

  test(
    "copies the renamed member with the generated script",
    async ({ signal }) => {
      await ws.runDeploy(signal, CLI_BUDGET_MS.migratingDeploy);

      const resp = await ws.client.getTailorDBType({
        workspaceId: ws.workspaceId,
        namespaceName: ws.tailordbName,
        tailordbTypeName: "User",
      });
      const members = resp.tailordbType?.schema?.fields.address?.fields ?? {};
      expect(Object.keys(members).toSorted()).toEqual(["city", "zipCode"]);
      expect(members.zipCode?.required).toBe(true);
    },
    cliTestTimeout(CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "reads the copied member back under its new name",
    async ({ signal }) => {
      updateTypeFile("zipCode", [
        "seedMarker: db.string({ optional: true })",
        "readbackMarker: db.string({ optional: true })",
      ]);
      await ws.runGenerate(signal);

      ws.overwriteMigrationScript(
        ws.latestMigrationNumber(),
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  const rows = await trx.selectFrom("User").selectAll().orderBy("id", "asc").execute();
  // The platform does not preserve member order, so compare sorted keys.
  const sorted = (value: Record<string, unknown>) =>
    JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
  const seen = rows
    .map((row) => {
      const raw: unknown = row.address;
      return row.id + "=" + typeof raw + ":" + sorted(raw as Record<string, unknown>);
    })
    .join("|");
  const expected = [
    "${FIRST_ID}=object:" + JSON.stringify({ city: "Tokyo", zipCode: "150-0001" }),
    "${SECOND_ID}=object:" + JSON.stringify({ city: "Osaka", zipCode: "530-0001" }),
  ].join("|");
  if (seen !== expected) {
    throw new Error("PROBE_MISMATCH " + seen);
  }
}
`,
      );

      const result = await ws.tryDeploy(signal, CLI_BUDGET_MS.migratingDeploy);
      expect(result.output).not.toContain("PROBE_MISMATCH");
      expect(result.ok).toBe(true);
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );
});
