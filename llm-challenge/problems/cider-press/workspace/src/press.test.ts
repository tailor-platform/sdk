import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import creditDelivery from "./executor/creditDelivery";
import { getDB } from "./generated/db";
import { pgliteSchema } from "./generated/db.pglite";
import pressBalance from "./resolver/pressBalance";

const pglite = new PGlite();
const orla = "00000000-0000-4000-8000-000000000001";
const tam = "00000000-0000-4000-8000-000000000002";
const office = {
  id: "00000000-0000-4000-8000-000000000009",
  type: "machine_user",
  attributes: { role: "OFFICE" },
} as never;

const balanceOf = async (growerId: string) =>
  await pressBalance.body({
    caller: office,
    invoker: office,
    env: {},
    input: { growerId },
  } as never);

beforeAll(async () => {
  await pglite.exec(pgliteSchema.press);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { press: pglite } });
  const db = getDB("press");
  for (const table of ["CreditEntry", "Delivery", "Draw", "Grower"] as const) {
    await db.deleteFrom(table).execute();
  }
  await db
    .insertInto("Grower")
    .values([
      { id: orla, name: "Orla", email: "orla@example.com", role: "GROWER", pressCredit: 12_000 },
      { id: tam, name: "Tam", email: "tam@example.com", role: "GROWER", pressCredit: 0 },
    ])
    .execute();
});

test("a new delivery earns its grower 600 millilitres per kilo", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { press: pglite } });

  const newRecord = await getDB("press")
    .insertInto("Delivery")
    .values({
      growerId: orla,
      ticket: "QP-1",
      variety: "Dabinett",
      kilos: 250,
      brix: "13.4",
      grade: "DESSERT",
      deliveredAt: new Date("2026-10-05T09:00:00Z"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await creditDelivery.operation.body({ newRecord } as never);

  const entries = await getDB("press")
    .selectFrom("CreditEntry")
    .select(["growerId", "source", "reference", "millilitres"])
    .execute();
  expect(entries).toEqual([
    { growerId: orla, source: "DELIVERY", reference: "QP-1", millilitres: 150_000 },
  ]);
});

test("a balance is the opening credit plus the grower's own entries", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { press: pglite } });
  await getDB("press")
    .insertInto("CreditEntry")
    .values([
      { growerId: orla, source: "DELIVERY", reference: "QP-1", millilitres: 150_000 },
      { growerId: orla, source: "VOUCHER", reference: "PV-1", millilitres: 5_000 },
      { growerId: tam, source: "DELIVERY", reference: "QP-2", millilitres: 60_000 },
    ])
    .execute();

  expect(await balanceOf(orla)).toEqual({ millilitres: 167_000 });
});

test("a grower without entries has the opening credit", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { press: pglite } });

  expect(await balanceOf(tam)).toEqual({ millilitres: 0 });
});
