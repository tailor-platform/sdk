/**
 * E2E coverage for a relation written on a field inside `db.object()`.
 *
 * The relation must reach the platform as a foreign key on the inner field, and
 * the platform must reject a nested value that points at a missing parent while
 * accepting one that points at an existing parent. The writes run inside a
 * migration script, the way the nested member suite reads its rows back.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test, expect, beforeAll } from "vitest";
import {
  formatMigrationNumber,
  getMigrationFilePath,
} from "../src/cli/commands/tailordb/migrate/snapshot";
import { CLI_BUDGET_MS, cliTestTimeout, runCli, type CliResult } from "./cli";
import { MigrationWorkspace } from "./migration-workspace";

const SEED_CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../sdk-plugin-seed/bin/cli.mjs",
);

const PARENT_ID = "60000000-0000-4000-8000-000000000001";
const SECOND_PARENT_ID = "60000000-0000-4000-8000-000000000002";
const MISSING_ID = "60000000-0000-4000-8000-0000000000ff";

describe("E2E: relation inside a nested field", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("nrel");
  ws.register();

  beforeAll(() => {
    fs.mkdirSync(path.join(ws.tempDir, "seed", "data"), { recursive: true });
    const binDir = path.join(ws.tempDir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(SEED_CLI, path.join(binDir, "tailor-seed"));
  });

  function writeOrderType(extraFields = ""): void {
    fs.writeFileSync(
      path.join(ws.tempDir, "tailordb", "order.ts"),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
import { user } from "./user";

export const order = db.table("Order", {
  info: db.object(
    { ownerID: db.uuid({ optional: true }).relation({ type: "keyOnly", toward: { table: user } }) },
    { optional: true },
  ),
  lines: db.object(
    { assigneeID: db.uuid().relation({ type: "keyOnly", toward: { table: user } }) },
    { array: true, optional: true },
  ),
${extraFields}}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type order = typeof order;
`,
    );
  }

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

  test(
    "stores the foreign key on the inner fields of a nested field",
    async ({ signal }) => {
      writeOrderType();
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      const resp = await ws.client.getTailorDBType({
        workspaceId: ws.workspaceId,
        namespaceName: ws.tailordbName,
        tailordbTypeName: "Order",
      });
      const fields = resp.tailordbType?.schema?.fields;
      expect(fields?.info?.fields.ownerID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "User",
        foreignKeyField: "id",
      });
      expect(fields?.lines?.fields.assigneeID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "User",
        foreignKeyField: "id",
      });
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.deploy),
  );

  async function migrateWithScript(
    extraFields: string,
    script: string,
    signal: AbortSignal,
  ): Promise<CliResult> {
    writeOrderType(extraFields);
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
    ws.overwriteMigrationScript(migrationNumber, script);
    return ws.runDeploy(signal, CLI_BUDGET_MS.migratingDeploy);
  }

  // A rejected write aborts the transaction, so each rejection runs in a migration of its own,
  // as the last statement.
  function rejectionScript(parentId: string, email: string, values: string): string {
    return `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  await trx
    .insertInto("User")
    .values({ id: "${parentId}", name: "Parent", email: "${email}" })
    .execute();
  await trx
    .insertInto("Order")
    .values({
      info: { ownerID: "${parentId}" },
      lines: [{ assigneeID: "${parentId}" }],
    })
    .execute();

  let message: string | null = null;
  try {
    await trx.insertInto("Order").values(${values}).execute();
  } catch (error) {
    message = String(error);
  }
  if (message === null) {
    throw new Error("a row pointing at a missing parent was accepted");
  }
  if (!/foreign key/i.test(message)) {
    throw new Error("unexpected error: " + message);
  }
}
`;
  }

  test(
    "accepts a value that points at an existing parent and rejects a nested value that points at a missing one",
    async ({ signal }) => {
      const deploy = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n",
        rejectionScript(
          PARENT_ID,
          "parent-one@example.com",
          `{ info: { ownerID: "${MISSING_ID}" }, lines: null }`,
        ),
        signal,
      );

      expect(deploy.exitCode).toBe(0);
      expect(deploy.output).toContain("Executing 1 data migration(s)");
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "rejects an element of a nested array that points at a missing parent",
    async ({ signal }) => {
      const deploy = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n",
        rejectionScript(
          SECOND_PARENT_ID,
          "parent-two@example.com",
          `{ info: null, lines: [{ assigneeID: "${MISSING_ID}" }] }`,
        ),
        signal,
      );

      expect(deploy.exitCode).toBe(0);
      expect(deploy.output).toContain("Executing 1 data migration(s)");
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "adds the relation to a nested field that already holds a value with no parent",
    async ({ signal }) => {
      const markers =
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n";

      writeLegacyType(false);
      await migrateWithScript(
        markers,
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  await trx.insertInto("Legacy").values({ info: { ownerID: "${MISSING_ID}" } }).execute();
}
`,
        signal,
      );

      writeLegacyType(true);
      const deploy = await migrateWithScript(
        markers,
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

  function deletionScript(parentId: string, email: string, order: string, expectRejected: boolean) {
    return `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  await trx
    .insertInto("User")
    .values({ id: "${parentId}", name: "Parent", email: "${email}" })
    .execute();
  await trx.insertInto("Order").values(${order}).execute();

  let message: string | null = null;
  try {
    await trx.deleteFrom("User").where("id", "=", "${parentId}").execute();
  } catch (error) {
    message = String(error);
  }
  ${
    expectRejected
      ? `if (message === null) throw new Error("the parent was deleted while a nested value points at it");
  if (!/foreign key|referenced/i.test(message)) throw new Error("unexpected error: " + message);`
      : `if (message !== null) throw new Error("deleting the parent failed: " + message);`
  }
}
`;
  }

  test(
    "refuses to delete a parent that a nested value points at",
    async ({ signal }) => {
      writeLegacyType(true);
      const deploy = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n  markerThree: db.string({ optional: true }),\n",
        deletionScript(
          "60000000-0000-4000-8000-000000000011",
          "delete-one@example.com",
          `{ info: { ownerID: "60000000-0000-4000-8000-000000000011" }, lines: null }`,
          true,
        ),
        signal,
      );

      expect(deploy.exitCode).toBe(0);
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "refuses to delete a parent that an element of a nested array points at",
    async ({ signal }) => {
      writeLegacyType(true);
      const deploy = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n  markerThree: db.string({ optional: true }),\n  markerFour: db.string({ optional: true }),\n",
        deletionScript(
          "60000000-0000-4000-8000-000000000012",
          "delete-two@example.com",
          `{ info: null, lines: [{ assigneeID: "60000000-0000-4000-8000-000000000012" }] }`,
          true,
        ),
        signal,
      );

      expect(deploy.exitCode).toBe(0);
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );

  function writeNodeType(tableName: "Node" | "Vertex"): void {
    const other = tableName === "Node" ? "vertex" : "node";
    fs.rmSync(path.join(ws.tempDir, "tailordb", `${other}.ts`), { force: true });
    const exportName = tableName.toLowerCase();
    fs.writeFileSync(
      path.join(ws.tempDir, "tailordb", `${exportName}.ts`),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";

export const ${exportName} = db.table("${tableName}", {
  parentID: db.uuid({ optional: true }).relation({ type: "keyOnly", toward: { table: "self" } }),
  info: db.object(
    { parentID: db.uuid({ optional: true }).relation({ type: "keyOnly", toward: { table: "self" } }) },
    { optional: true },
  ),
  links: db.object(
    { parentID: db.uuid({ optional: true }).relation({ type: "keyOnly", toward: { table: "self" } }) },
    { array: true, optional: true },
  ),
}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type ${exportName} = typeof ${exportName};
`,
    );
  }

  const ROOT_ID = "60000000-0000-4000-8000-000000000021";
  const CHILD_ID = "60000000-0000-4000-8000-000000000022";
  const GRANDCHILD_ID = "60000000-0000-4000-8000-000000000023";

  test(
    "stores a self-referential foreign key inside a nested field",
    async ({ signal }) => {
      writeNodeType("Node");
      const deploy = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n  markerThree: db.string({ optional: true }),\n  markerFour: db.string({ optional: true }),\n  markerFive: db.string({ optional: true }),\n",
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  await trx.insertInto("Node").values({ id: "${ROOT_ID}", parentID: null, info: null, links: [] }).execute();
  await trx
    .insertInto("Node")
    .values({
      id: "${CHILD_ID}",
      parentID: "${ROOT_ID}",
      info: { parentID: "${ROOT_ID}" },
      links: [{ parentID: "${ROOT_ID}" }],
    })
    .execute();
  await trx
    .insertInto("Node")
    .values({
      id: "${GRANDCHILD_ID}",
      parentID: "${CHILD_ID}",
      info: { parentID: "${CHILD_ID}" },
      links: [{ parentID: "${ROOT_ID}" }, { parentID: "${CHILD_ID}" }],
    })
    .execute();
}
`,
        signal,
      );

      expect(deploy.exitCode).toBe(0);
      const resp = await ws.client.getTailorDBType({
        workspaceId: ws.workspaceId,
        namespaceName: ws.tailordbName,
        tailordbTypeName: "Node",
      });
      const fields = resp.tailordbType?.schema?.fields;
      expect(fields?.info?.fields.parentID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "Node",
        foreignKeyField: "id",
      });
      expect(fields?.links?.fields.parentID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "Node",
        foreignKeyField: "id",
      });
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "rejects a nested self-reference that points at a missing row",
    async ({ signal }) => {
      const deploy = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n  markerThree: db.string({ optional: true }),\n  markerFour: db.string({ optional: true }),\n  markerFive: db.string({ optional: true }),\n  markerSix: db.string({ optional: true }),\n",
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  let message: string | null = null;
  try {
    await trx.insertInto("Node").values({ info: null, links: [{ parentID: "${MISSING_ID}" }] }).execute();
  } catch (error) {
    message = String(error);
  }
  if (message === null) throw new Error("a nested self-reference to a missing row was accepted");
  if (!/foreign key/i.test(message)) throw new Error("unexpected error: " + message);
}
`,
        signal,
      );

      expect(deploy.exitCode).toBe(0);
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy),
  );

  test(
    "copies rows whose nested values point at their own table when the table is renamed",
    async ({ signal }) => {
      writeNodeType("Vertex");
      await ws.runGenerate(signal, ["--rename", "Node:Vertex"]);
      const script = fs.readFileSync(
        getMigrationFilePath(ws.migrationsDir, ws.latestMigrationNumber(), "migrate"),
        "utf-8",
      );
      expect(script).toContain("clearNestedReferences");

      const deploy = await ws.runDeploy(signal, CLI_BUDGET_MS.migratingDeploy);
      expect(deploy.exitCode).toBe(0);

      const readBack = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n  markerThree: db.string({ optional: true }),\n  markerFour: db.string({ optional: true }),\n  markerFive: db.string({ optional: true }),\n  markerSix: db.string({ optional: true }),\n  markerSeven: db.string({ optional: true }),\n",
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  const rows = await trx.selectFrom("Vertex").selectAll().orderBy("id", "asc").execute();
  const seen = JSON.stringify(
    rows.map((row) => ({ id: row.id, parentID: row.parentID, info: row.info, links: row.links })),
  );
  const expected = JSON.stringify([
    { id: "${ROOT_ID}", parentID: null, info: null, links: [] },
    {
      id: "${CHILD_ID}",
      parentID: "${ROOT_ID}",
      info: { parentID: "${ROOT_ID}" },
      links: [{ parentID: "${ROOT_ID}" }],
    },
    {
      id: "${GRANDCHILD_ID}",
      parentID: "${CHILD_ID}",
      info: { parentID: "${CHILD_ID}" },
      links: [{ parentID: "${ROOT_ID}" }, { parentID: "${CHILD_ID}" }],
    },
  ]);
  if (seen !== expected) throw new Error("PROBE_MISMATCH " + seen);
}
`,
        signal,
      );
      expect(readBack.exitCode).toBe(0);
    },
    cliTestTimeout(
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.migratingDeploy,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.migratingDeploy,
    ),
  );

  const SEED_ROOT_ID = "60000000-0000-4000-8000-000000000031";
  const SEED_CHILD_ID = "60000000-0000-4000-8000-000000000032";
  const SEED_GRANDCHILD_ID = "60000000-0000-4000-8000-000000000033";

  test(
    "seeds rows that point at their own table through nested values, whatever order the data lists them in",
    async ({ signal }) => {
      const rows = [
        {
          id: SEED_GRANDCHILD_ID,
          parentID: SEED_CHILD_ID,
          info: { parentID: SEED_CHILD_ID },
          links: [{ parentID: SEED_ROOT_ID }, { parentID: SEED_CHILD_ID }],
        },
        {
          id: SEED_CHILD_ID,
          parentID: SEED_ROOT_ID,
          info: { parentID: SEED_ROOT_ID },
          links: [{ parentID: SEED_ROOT_ID }],
        },
        { id: SEED_ROOT_ID, parentID: null, info: null, links: [] },
      ];
      fs.writeFileSync(
        path.join(ws.tempDir, "seed", "data", "Vertex.jsonl"),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );

      await runCli(
        [
          "seed",
          "apply",
          "Vertex",
          "--config",
          ws.createConfig(),
          "--workspace-id",
          ws.workspaceId,
        ],
        { cwd: ws.tempDir, timeoutMs: CLI_BUDGET_MS.deploy, signal },
      );

      const readBack = await migrateWithScript(
        "  markerOne: db.string({ optional: true }),\n  markerTwo: db.string({ optional: true }),\n  markerThree: db.string({ optional: true }),\n  markerFour: db.string({ optional: true }),\n  markerFive: db.string({ optional: true }),\n  markerSix: db.string({ optional: true }),\n  markerSeven: db.string({ optional: true }),\n  markerEight: db.string({ optional: true }),\n",
        `import type { Transaction } from "./db";

export async function main(trx: Transaction): Promise<void> {
  const rows = await trx
    .selectFrom("Vertex")
    .selectAll()
    .where("id", "in", ["${SEED_ROOT_ID}", "${SEED_CHILD_ID}", "${SEED_GRANDCHILD_ID}"])
    .orderBy("id", "asc")
    .execute();
  const seen = JSON.stringify(
    rows.map((row) => ({ id: row.id, parentID: row.parentID, info: row.info, links: row.links })),
  );
  const expected = JSON.stringify(${JSON.stringify(
    [...rows].toSorted((a, b) => a.id.localeCompare(b.id)),
  )});
  if (seen !== expected) throw new Error("PROBE_MISMATCH " + seen);
}
`,
        signal,
      );
      expect(readBack.exitCode).toBe(0);
    },
    cliTestTimeout(
      CLI_BUDGET_MS.deploy,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.migratingDeploy,
    ),
  );
});
