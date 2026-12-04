/**
 * E2E coverage for a relation written on a field inside `db.object()`.
 *
 * The relation must reach the platform as a foreign key on the inner field, and
 * the platform must reject a nested value that points at a missing parent while
 * accepting one that points at an existing parent. One deploy builds the schema;
 * every case then writes through `tailor function run`, which keeps a refused
 * write from aborting the cases that follow.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test, expect } from "vitest";
import { CLI_BUDGET_MS, cliTestTimeout } from "./cli";
import { GENERATE_AND_DEPLOY_TEST_TIMEOUT_MS, MigrationWorkspace } from "./migration-workspace";

const PARENT_ID = "60000000-0000-4000-8000-000000000001";
const SECOND_PARENT_ID = "60000000-0000-4000-8000-000000000002";
const MISSING_ID = "60000000-0000-4000-8000-0000000000ff";
const DELETE_ONE_ID = "60000000-0000-4000-8000-000000000011";
const DELETE_TWO_ID = "60000000-0000-4000-8000-000000000012";
const ROOT_ID = "60000000-0000-4000-8000-000000000021";
const CHILD_ID = "60000000-0000-4000-8000-000000000022";
const GRANDCHILD_ID = "60000000-0000-4000-8000-000000000023";

const SCRIPT_TEST_TIMEOUT_MS = cliTestTimeout(CLI_BUDGET_MS.script);
const SCRIPT_PAIR_TEST_TIMEOUT_MS = cliTestTimeout(CLI_BUDGET_MS.script, CLI_BUDGET_MS.script);

type Attempt = { accepted: boolean; message?: string };

describe("E2E: relation inside a nested field", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("nrel");
  ws.register();

  function writeTypes(): void {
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
}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type order = typeof order;
`,
    );
    fs.writeFileSync(
      path.join(ws.tempDir, "tailordb", "node.ts"),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";

export const node = db.table("Node", {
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

export type node = typeof node;
`,
    );
  }

  async function attempt(statement: string, signal: AbortSignal): Promise<Attempt> {
    return (await ws.runTailorDBScript(
      `  try {
    await ${statement};
    return { accepted: true };
  } catch (error) {
    return { accepted: false, message: String(error) };
  }`,
      signal,
    )) as Attempt;
  }

  function insertUser(id: string, email: string): string {
    return `db.insertInto("User").values({ id: "${id}", name: "Parent", email: "${email}" }).execute()`;
  }

  async function fieldsOf(tableName: string) {
    const resp = await ws.client.getTailorDBType({
      workspaceId: ws.workspaceId,
      namespaceName: ws.tailordbName,
      tailordbTypeName: tableName,
    });
    return resp.tailordbType?.schema?.fields;
  }

  test(
    "stores the foreign key on the inner fields of a nested field",
    async ({ signal }) => {
      writeTypes();
      await ws.runGenerate(signal);
      await ws.runDeploy(signal);

      const fields = await fieldsOf("Order");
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
    GENERATE_AND_DEPLOY_TEST_TIMEOUT_MS,
  );

  test(
    "accepts a value that points at an existing parent and rejects a nested value that points at a missing one",
    async ({ signal }) => {
      expect(await attempt(insertUser(PARENT_ID, "parent-one@example.com"), signal)).toEqual({
        accepted: true,
      });
      expect(
        await attempt(
          `db.insertInto("Order").values({ info: { ownerID: "${PARENT_ID}" }, lines: [{ assigneeID: "${PARENT_ID}" }] }).execute()`,
          signal,
        ),
      ).toEqual({ accepted: true });

      const rejected = await attempt(
        `db.insertInto("Order").values({ info: { ownerID: "${MISSING_ID}" }, lines: null }).execute()`,
        signal,
      );
      expect(rejected.accepted).toBe(false);
      expect(rejected.message).toMatch(/foreign key/i);
    },
    cliTestTimeout(CLI_BUDGET_MS.script, CLI_BUDGET_MS.script, CLI_BUDGET_MS.script),
  );

  test(
    "rejects an element of a nested array that points at a missing parent",
    async ({ signal }) => {
      expect(await attempt(insertUser(SECOND_PARENT_ID, "parent-two@example.com"), signal)).toEqual(
        { accepted: true },
      );

      const rejected = await attempt(
        `db.insertInto("Order").values({ info: null, lines: [{ assigneeID: "${MISSING_ID}" }] }).execute()`,
        signal,
      );
      expect(rejected.accepted).toBe(false);
      expect(rejected.message).toMatch(/foreign key/i);
    },
    SCRIPT_PAIR_TEST_TIMEOUT_MS,
  );

  test(
    "refuses to delete a parent that a nested value points at",
    async ({ signal }) => {
      expect(await attempt(insertUser(DELETE_ONE_ID, "delete-one@example.com"), signal)).toEqual({
        accepted: true,
      });
      expect(
        await attempt(
          `db.insertInto("Order").values({ info: { ownerID: "${DELETE_ONE_ID}" }, lines: null }).execute()`,
          signal,
        ),
      ).toEqual({ accepted: true });

      const refused = await attempt(
        `db.deleteFrom("User").where("id", "=", "${DELETE_ONE_ID}").execute()`,
        signal,
      );
      expect(refused.accepted).toBe(false);
      expect(refused.message).toMatch(/foreign key|referenced/i);
    },
    cliTestTimeout(CLI_BUDGET_MS.script, CLI_BUDGET_MS.script, CLI_BUDGET_MS.script),
  );

  test(
    "refuses to delete a parent that an element of a nested array points at",
    async ({ signal }) => {
      expect(await attempt(insertUser(DELETE_TWO_ID, "delete-two@example.com"), signal)).toEqual({
        accepted: true,
      });
      expect(
        await attempt(
          `db.insertInto("Order").values({ info: null, lines: [{ assigneeID: "${DELETE_TWO_ID}" }] }).execute()`,
          signal,
        ),
      ).toEqual({ accepted: true });

      const refused = await attempt(
        `db.deleteFrom("User").where("id", "=", "${DELETE_TWO_ID}").execute()`,
        signal,
      );
      expect(refused.accepted).toBe(false);
      expect(refused.message).toMatch(/foreign key|referenced/i);
    },
    cliTestTimeout(CLI_BUDGET_MS.script, CLI_BUDGET_MS.script, CLI_BUDGET_MS.script),
  );

  test(
    "stores a self-referential foreign key inside a nested field",
    async ({ signal }) => {
      const fields = await fieldsOf("Node");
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

      const tree = await ws.runTailorDBScript(
        `  await db.insertInto("Node").values({ id: "${ROOT_ID}", parentID: null, info: null, links: [] }).execute();
  await db
    .insertInto("Node")
    .values({
      id: "${CHILD_ID}",
      parentID: "${ROOT_ID}",
      info: { parentID: "${ROOT_ID}" },
      links: [{ parentID: "${ROOT_ID}" }],
    })
    .execute();
  await db
    .insertInto("Node")
    .values({
      id: "${GRANDCHILD_ID}",
      parentID: "${CHILD_ID}",
      info: { parentID: "${CHILD_ID}" },
      links: [{ parentID: "${ROOT_ID}" }, { parentID: "${CHILD_ID}" }],
    })
    .execute();
  return await db.selectFrom("Node").select("id").orderBy("id", "asc").execute();`,
        signal,
      );
      expect(tree).toEqual([{ id: ROOT_ID }, { id: CHILD_ID }, { id: GRANDCHILD_ID }]);
    },
    SCRIPT_TEST_TIMEOUT_MS,
  );

  test(
    "rejects a nested self-reference that points at a missing row",
    async ({ signal }) => {
      const rejected = await attempt(
        `db.insertInto("Node").values({ info: null, links: [{ parentID: "${MISSING_ID}" }] }).execute()`,
        signal,
      );
      expect(rejected.accepted).toBe(false);
      expect(rejected.message).toMatch(/foreign key/i);
    },
    SCRIPT_TEST_TIMEOUT_MS,
  );
});
