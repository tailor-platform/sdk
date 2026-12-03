import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import borrowTool from "./borrowTool";
import listTools from "./listTools";
import returnTool from "./returnTool";

const pglite = new PGlite();
const alice = "00000000-0000-4000-8000-000000000001";
const drill = "00000000-0000-4000-8000-000000000101";

beforeAll(async () => {
  await pglite.exec(pgliteSchema.shed);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { shed: pglite } });
  const db = getDB("shed");
  await db.deleteFrom("Loan").execute();
  await db.deleteFrom("Tool").execute();
  await db.deleteFrom("Member").execute();
  await db
    .insertInto("Member")
    .values({ id: alice, name: "Alice", email: "alice@example.com", role: "MEMBER" })
    .execute();
  await db.insertInto("Tool").values({ id: drill, name: "Drill", lateFeePerDay: "1.50" }).execute();
});

test("borrow, list, and return a tool", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { shed: pglite } });
  const caller = { id: alice, type: "user", attributes: { role: "MEMBER" } } as never;
  const context = { caller, invoker: caller, env: {} };

  const { loanId } = await borrowTool.body({
    ...context,
    input: { toolId: drill, dueOn: "2026-07-10" },
  } as never);
  const during = await listTools.body({ ...context, input: {} } as never);
  expect(during.tools).toEqual([{ id: drill, name: "Drill", available: false }]);

  await returnTool.body({ ...context, input: { loanId } } as never);
  const after = await listTools.body({ ...context, input: {} } as never);
  expect(after.tools).toEqual([{ id: drill, name: "Drill", available: true }]);
});
