/**
 * E2E coverage for adding a relation to a nested field that already holds a
 * value whose parent does not exist. The migration must leave the stored value
 * alone and only turn the inner field into a foreign key.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test, expect } from "vitest";
import { CLI_BUDGET_MS, cliTestTimeout } from "./cli";
import { MigrationWorkspace } from "./migration-workspace";

const MISSING_ID = "60000000-0000-4000-8000-0000000000ff";

describe("E2E: relation added to a nested field that holds a value", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("nexist");
  ws.register();

  function writeLegacyType(withRelation: boolean): void {
    const relation = withRelation ? '.relation({ type: "keyOnly", toward: { table: user } })' : "";
    fs.writeFileSync(
      path.join(ws.tempDir, "tailordb", "legacy.ts"),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
${withRelation ? 'import { user } from "./user";\n' : ""}
export const legacy = db.table("Legacy", {
  info: db.object({ ownerID: db.uuid({ optional: true })${relation} }),
}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type legacy = typeof legacy;
`,
    );
  }

  function writeMarkerType(markers: number): void {
    const fields = Array.from(
      { length: markers },
      (_, index) => `  marker${index}: db.string({ optional: true }),\n`,
    ).join("");
    fs.writeFileSync(
      path.join(ws.tempDir, "tailordb", "marker.ts"),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";

export const marker = db.table("Marker", {
${fields}}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type marker = typeof marker;
`,
    );
  }

  async function migrateWithScript(markers: number, script: string, signal: AbortSignal) {
    writeMarkerType(markers);
    await ws.runGenerate(signal);
    const migrationNumber = ws.latestMigrationNumber();
    await ws.runScript(migrationNumber, signal);
    ws.overwriteMigrationScript(migrationNumber, script);
    return ws.runDeploy(signal, CLI_BUDGET_MS.migratingDeploy);
  }

  test(
    "deploys the schema the case builds on",
    async ({ signal }) => {
      writeLegacyType(false);
      writeMarkerType(0);
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      expect(await ws.getTailorDBTypeFields("Legacy")).toContain("info");
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.deploy),
  );

  test(
    "adds the relation to a nested field that already holds a value with no parent",
    async ({ signal }) => {
      await migrateWithScript(
        1,
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  await trx.insertInto("Legacy").values({ info: { ownerID: "${MISSING_ID}" } }).execute();
}
`,
        signal,
      );

      writeLegacyType(true);
      const deploy = await migrateWithScript(
        2,
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  const rows = await trx.selectFrom("Legacy").select("info").execute();
  if (rows.length !== 1 || rows[0]?.info?.ownerID !== "${MISSING_ID}") {
    throw new Error("the stored value did not survive: " + JSON.stringify(rows));
  }
}
`,
        signal,
      );

      expect(deploy.exitCode).toBe(0);
      const resp = await ws.client.getTailorDBType({
        workspaceId: ws.workspaceId,
        namespaceName: ws.tailordbName,
        tailordbTypeName: "Legacy",
      });
      expect(resp.tailordbType?.schema?.fields.info?.fields.ownerID?.foreignKey).toBe(true);
    },
    cliTestTimeout(
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.migratingDeploy,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.migratingDeploy,
    ),
  );
});
