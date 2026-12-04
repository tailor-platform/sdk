/**
 * E2E coverage for removing or changing a parent that an array field, or a
 * field inside a nested object, still points at.
 *
 * One deploy builds the schema. Each case then runs the same statements against
 * PGlite (the schema `migration script` writes) and against the platform through
 * `tailor function run`, and the statements themselves assert that the write is
 * refused. Every case owns its IDs, so the cases can share the deployment.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, test, expect } from "vitest";
import { getMigrationFilePath } from "../src/cli/commands/tailordb/migrate/snapshot";
import { importTypeScriptFile } from "../src/cli/commands/tailordb/migrate/test-helpers/typescript-module";
import { createKyselyPGlite } from "../src/vitest/pglite-kysely";
import { CLI_BUDGET_MS, cliTestTimeout } from "./cli";
import { MigrationWorkspace } from "./migration-workspace";

const CASE_TEST_TIMEOUT_MS = cliTestTimeout(CLI_BUDGET_MS.script);

describe("E2E: parent referenced from an array or nested value", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("parent");
  ws.register();
  let pgliteSchema = "";
  let caseCount = 0;

  function writeOrderType(markers: number): void {
    const markerFields = Array.from(
      { length: markers },
      (_, index) => `  marker${index}: db.string({ optional: true }),\n`,
    ).join("");
    fs.writeFileSync(
      path.join(ws.tempDir, "tailordb", "order.ts"),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
import { user } from "./user";

export const order = db.table("Order", {
  ownerIDs: db.uuid({ array: true, optional: true }).relation({ type: "keyOnly", toward: { table: user } }),
  emails: db.string({ array: true, optional: true }).relation({ type: "keyOnly", toward: { table: user, key: "email" } }),
  siblingIDs: db.uuid({ array: true, optional: true }).relation({ type: "keyOnly", toward: { table: "self" } }),
  info: db.object(
    { ownerID: db.uuid({ optional: true }).relation({ type: "keyOnly", toward: { table: user } }) },
    { optional: true },
  ),
${markerFields}}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type order = typeof order;
`,
    );
  }

  function nextIds(): { parent: string; second: string } {
    caseCount += 1;
    const suffix = String(caseCount).padStart(10, "0");
    return {
      parent: `70000000-0000-4000-8000-${suffix}01`,
      second: `70000000-0000-4000-8000-${suffix}02`,
    };
  }

  function parentAndOrder(id: string, order: string, email: string): string {
    return `  await trx
    .insertInto("User")
    .values({ id: "${id}", name: "Parent", email: "${email}" })
    .execute();
  await trx.insertInto("Order").values(${order}).execute();`;
  }

  function orders(...rows: string[]): string {
    return rows
      .map((row) => `  await trx.insertInto("Order").values(${row}).execute();`)
      .join("\n");
  }

  function refusedWriteBody(setup: string, refused: string): string {
    return `${setup}

  let message: string | null = null;
  try {
    await ${refused};
  } catch (error) {
    message = String(error);
  }
  if (message === null) {
    throw new Error("the write was accepted although a row still points at the parent");
  }
  if (!/foreign key/i.test(message)) {
    throw new Error("unexpected error: " + message);
  }
  return "refused";`;
  }

  async function runOnPglite(body: string): Promise<unknown> {
    const scriptPath = path.join(ws.tempDir, "cases", `case-${caseCount}.ts`);
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(
      scriptPath,
      `export async function main(trx: any): Promise<string> {\n${body}\n}\n`,
    );
    const { main } = await importTypeScriptFile(scriptPath);
    const pglite = new PGlite();
    const db = createKyselyPGlite(pglite);
    try {
      await pglite.exec(pgliteSchema);
      return await db.transaction().execute(main);
    } finally {
      await db.destroy();
    }
  }

  async function runCase(
    body: string,
    signal: AbortSignal,
  ): Promise<{ pglite: unknown; platform: unknown }> {
    const pglite = await runOnPglite(body);
    const platform = await ws.runTailorDBScript(`  const trx = db;\n${body}`, signal);
    return { pglite, platform };
  }

  test(
    "deploys the schema the cases build on",
    async ({ signal }) => {
      writeOrderType(0);
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      expect(await ws.getTailorDBTypeFields("Order")).toEqual(
        expect.arrayContaining(["ownerIDs", "emails", "siblingIDs", "info"]),
      );

      writeOrderType(1);
      await ws.runGenerate(signal);
      const migrationNumber = ws.latestMigrationNumber();
      await ws.runScript(migrationNumber, signal);
      const { pgliteSchema: schemas } = await importTypeScriptFile(
        getMigrationFilePath(ws.migrationsDir, migrationNumber, "pgliteSchema"),
      );
      pgliteSchema = schemas[ws.tailordbName];
      expect(pgliteSchema).toContain("Order");
    },
    cliTestTimeout(
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.deploy,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.local,
    ),
  );

  test(
    "refuses to delete a parent that an element of an array field points at",
    async ({ signal }) => {
      const { parent } = nextIds();
      const outcome = await runCase(
        refusedWriteBody(
          parentAndOrder(parent, `{ ownerIDs: ["${parent}"] }`, "array@example.com"),
          `trx.deleteFrom("User").where("id", "=", "${parent}").execute()`,
        ),
        signal,
      );
      expect(outcome).toEqual({ pglite: "refused", platform: "refused" });
    },
    CASE_TEST_TIMEOUT_MS,
  );

  test(
    "refuses to delete a parent that a nested value points at",
    async ({ signal }) => {
      const { parent } = nextIds();
      const outcome = await runCase(
        refusedWriteBody(
          parentAndOrder(parent, `{ info: { ownerID: "${parent}" } }`, "nested@example.com"),
          `trx.deleteFrom("User").where("id", "=", "${parent}").execute()`,
        ),
        signal,
      );
      expect(outcome).toEqual({ pglite: "refused", platform: "refused" });
    },
    CASE_TEST_TIMEOUT_MS,
  );

  test(
    "refuses to delete a parent that an array field points at by another key",
    async ({ signal }) => {
      const { parent } = nextIds();
      const outcome = await runCase(
        refusedWriteBody(
          parentAndOrder(parent, `{ emails: ["keyed@example.com"] }`, "keyed@example.com"),
          `trx.deleteFrom("User").where("id", "=", "${parent}").execute()`,
        ),
        signal,
      );
      expect(outcome).toEqual({ pglite: "refused", platform: "refused" });
    },
    CASE_TEST_TIMEOUT_MS,
  );

  test(
    "refuses to change the key a parent is pointed at by",
    async ({ signal }) => {
      const { parent } = nextIds();
      const outcome = await runCase(
        refusedWriteBody(
          parentAndOrder(parent, `{ emails: ["renamed@example.com"] }`, "renamed@example.com"),
          `trx.updateTable("User").set({ email: "other@example.com" }).where("id", "=", "${parent}").execute()`,
        ),
        signal,
      );
      expect(outcome).toEqual({ pglite: "refused", platform: "refused" });
    },
    CASE_TEST_TIMEOUT_MS,
  );

  test(
    "refuses to delete a row whose array points at the row itself",
    async ({ signal }) => {
      const { parent } = nextIds();
      const outcome = await runCase(
        refusedWriteBody(
          `${orders(`{ id: "${parent}" }`)}
  await trx.updateTable("Order").set({ siblingIDs: ["${parent}"] }).where("id", "=", "${parent}").execute();`,
          `trx.deleteFrom("Order").where("id", "=", "${parent}").execute()`,
        ),
        signal,
      );
      expect(outcome).toEqual({ pglite: "refused", platform: "refused" });
    },
    CASE_TEST_TIMEOUT_MS,
  );

  test(
    "refuses to delete in one statement two rows that point at each other",
    async ({ signal }) => {
      const { parent, second } = nextIds();
      const outcome = await runCase(
        refusedWriteBody(
          orders(`{ id: "${second}" }`, `{ id: "${parent}", siblingIDs: ["${second}"] }`),
          `trx.deleteFrom("Order").where("id", "in", ["${parent}", "${second}"]).execute()`,
        ),
        signal,
      );
      expect(outcome).toEqual({ pglite: "refused", platform: "refused" });
    },
    CASE_TEST_TIMEOUT_MS,
  );

  test(
    "deletes a row that pointed at itself once its reference is cleared",
    async ({ signal }) => {
      const { parent } = nextIds();
      const outcome = await runCase(
        `${orders(`{ id: "${parent}" }`)}
  await trx.updateTable("Order").set({ siblingIDs: ["${parent}"] }).where("id", "=", "${parent}").execute();
  await trx.updateTable("Order").set({ siblingIDs: null }).where("id", "=", "${parent}").execute();
  await trx.deleteFrom("Order").where("id", "=", "${parent}").execute();
  const rest = await trx.selectFrom("Order").select("id").where("id", "=", "${parent}").execute();
  if (rest.length !== 0) throw new Error("the row was not deleted");
  return "deleted";`,
        signal,
      );
      expect(outcome).toEqual({ pglite: "deleted", platform: "deleted" });
    },
    CASE_TEST_TIMEOUT_MS,
  );
});
