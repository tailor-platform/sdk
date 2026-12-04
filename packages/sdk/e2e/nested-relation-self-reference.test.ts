/**
 * E2E coverage for rows whose nested values point at their own table: the
 * generated migration must copy them when the table is renamed, and
 * `seed apply` must load them whatever order the data lists them in.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test, expect, beforeAll } from "vitest";
import { getMigrationFilePath } from "../src/cli/commands/tailordb/migrate/snapshot";
import { CLI_BUDGET_MS, cliTestTimeout, runCli } from "./cli";
import { MigrationWorkspace } from "./migration-workspace";

const SEED_CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../sdk-plugin-seed/bin/cli.mjs",
);

const ROOT_ID = "60000000-0000-4000-8000-000000000021";
const CHILD_ID = "60000000-0000-4000-8000-000000000022";
const GRANDCHILD_ID = "60000000-0000-4000-8000-000000000023";

const SEED_ROOT_ID = "60000000-0000-4000-8000-000000000031";
const SEED_CHILD_ID = "60000000-0000-4000-8000-000000000032";
const SEED_GRANDCHILD_ID = "60000000-0000-4000-8000-000000000033";

const TREE = [
  { id: ROOT_ID, parentID: null, info: null, links: [] },
  {
    id: CHILD_ID,
    parentID: ROOT_ID,
    info: { parentID: ROOT_ID },
    links: [{ parentID: ROOT_ID }],
  },
  {
    id: GRANDCHILD_ID,
    parentID: CHILD_ID,
    info: { parentID: CHILD_ID },
    links: [{ parentID: ROOT_ID }, { parentID: CHILD_ID }],
  },
];

const SEEDED_TREE = [
  { id: SEED_ROOT_ID, parentID: null, info: null, links: [] },
  {
    id: SEED_CHILD_ID,
    parentID: SEED_ROOT_ID,
    info: { parentID: SEED_ROOT_ID },
    links: [{ parentID: SEED_ROOT_ID }],
  },
  {
    id: SEED_GRANDCHILD_ID,
    parentID: SEED_CHILD_ID,
    info: { parentID: SEED_CHILD_ID },
    links: [{ parentID: SEED_ROOT_ID }, { parentID: SEED_CHILD_ID }],
  },
];

describe("E2E: nested self-reference across rename and seed", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("nself");
  ws.register();

  beforeAll(() => {
    fs.mkdirSync(path.join(ws.tempDir, "seed", "data"), { recursive: true });
    const binDir = path.join(ws.tempDir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(SEED_CLI, path.join(binDir, "tailor-seed"));
  });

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

  function readRows(tableName: string, ids: string[], signal: AbortSignal): Promise<unknown> {
    return ws.runTailorDBScript(
      `  const rows = await db
    .selectFrom("${tableName}")
    .selectAll()
    .where("id", "in", ${JSON.stringify(ids)})
    .orderBy("id", "asc")
    .execute();
  return rows.map((row) => ({ id: row.id, parentID: row.parentID, info: row.info, links: row.links }));`,
      signal,
    );
  }

  test(
    "deploys the table and fills it with rows that point at each other",
    async ({ signal }) => {
      writeNodeType("Node");
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      await ws.runTailorDBScript(
        TREE.map(
          (row) => `  await db.insertInto("Node").values(${JSON.stringify(row)}).execute();`,
        ).join("\n"),
        signal,
      );
      expect(
        await readRows(
          "Node",
          TREE.map((row) => row.id),
          signal,
        ),
      ).toEqual(TREE);
    },
    cliTestTimeout(
      CLI_BUDGET_MS.local,
      CLI_BUDGET_MS.deploy,
      CLI_BUDGET_MS.script,
      CLI_BUDGET_MS.script,
    ),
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

      expect(
        await readRows(
          "Vertex",
          TREE.map((row) => row.id),
          signal,
        ),
      ).toEqual(TREE);
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.migratingDeploy, CLI_BUDGET_MS.script),
  );

  test(
    "seeds rows that point at their own table through nested values, whatever order the data lists them in",
    async ({ signal }) => {
      fs.writeFileSync(
        path.join(ws.tempDir, "seed", "data", "Vertex.jsonl"),
        [...SEEDED_TREE]
          .toReversed()
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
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

      expect(
        await readRows(
          "Vertex",
          SEEDED_TREE.map((row) => row.id),
          signal,
        ),
      ).toEqual(SEEDED_TREE);
    },
    cliTestTimeout(CLI_BUDGET_MS.deploy, CLI_BUDGET_MS.script),
  );
});
