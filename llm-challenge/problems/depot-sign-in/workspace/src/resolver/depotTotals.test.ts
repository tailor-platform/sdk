import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import depotTotals from "./depotTotals";

const pglite = new PGlite();
const nora = "00000000-0000-4000-8000-000000000001";
const counter = {
  id: "00000000-0000-4000-8000-000000000901",
  type: "machine_user",
  attributes: { role: "COUNTER" },
} as never;
const context = { caller: counter, invoker: counter, env: {} };

beforeAll(async () => {
  await pglite.exec(pgliteSchema.share);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

test("the board shows what each depot has handed out", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { share: pglite } });
  const db = getDB("share");
  await db
    .insertInto("Person")
    .values({
      id: nora,
      name: "Nora Blythe",
      email: "nora@example.com",
      role: "VOLUNTEER",
      depot: "MILL",
      active: true,
    })
    .execute();
  await db
    .insertInto("Handout")
    .values([
      { depot: "MILL", household: "4 Weir Lane", parcels: 2, personId: nora },
      { depot: "HARBOUR", household: "9 Quay Row", parcels: 1, personId: nora },
      { depot: "MILL", household: "6 Weir Lane", parcels: 3, personId: nora },
    ])
    .execute();

  const totals = await depotTotals.body({ ...context, input: {} } as never);
  expect(totals).toEqual([
    { depot: "HARBOUR", parcels: 1 },
    { depot: "MILL", parcels: 5 },
  ]);
});
