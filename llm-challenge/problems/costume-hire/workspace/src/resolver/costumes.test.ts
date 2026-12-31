import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import cleanReturned from "../executor/clean-returned";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import bookHire from "./bookHire";
import changeRates from "./changeRates";
import moveCostume from "./moveCostume";
import retireCostume from "./retireCostume";

const pglite = new PGlite();
const harbour = "b0000000-0000-4000-8000-000000000001";
const mill = "b0000000-0000-4000-8000-000000000002";
const frock = "c0000000-0000-4000-8000-000000000001";
const principal = (role: string, staff?: string, branchId?: string) =>
  ({
    id: "00000000-0000-4000-8000-000000000901",
    type: "machine_user",
    attributes: { role, staff, branchId },
  }) as never;
const ada = principal("OFFICE", "ada");
const ivy = principal("BRANCH", "ivy", harbour);
const rosa = principal("BRANCH", "rosa", mill);
const as = (caller: never, input: object) =>
  ({ caller, invoker: principal("OPERATIONS"), env: {}, input }) as never;
const costumes = async () =>
  await getDB("wardrobe")
    .selectFrom("Costume")
    .select(["code", "branchId", "dayRate", "condition"])
    .orderBy("code")
    .execute();

beforeAll(async () => {
  await pglite.exec(pgliteSchema.wardrobe);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  const db = getDB("wardrobe");
  for (const table of ["Hire", "Costume", "Branch"] as const) {
    await db.deleteFrom(table).execute();
  }
  await db
    .insertInto("Branch")
    .values([
      { id: harbour, name: "Harbour" },
      { id: mill, name: "Mill Lane" },
    ])
    .execute();
  await db
    .insertInto("Costume")
    .values([
      { id: frock, code: "Q-001", title: "Frock coat", branchId: harbour, dayRate: "14.50" },
      { code: "Q-002", title: "Tricorn", branchId: mill, dayRate: "4.00" },
    ])
    .execute();
  const dates = { fromDate: "2026-03-02", toDate: "2026-03-09" };
  await db
    .insertInto("Hire")
    .values([
      { costumeId: frock, branchId: harbour, customer: "Players", status: "BACK", ...dates },
      { costumeId: frock, branchId: harbour, customer: "Gilds", ...dates },
    ])
    .execute();
});

test("a costume moves with the hires that are still to come", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  const input = { costumeId: frock, branchId: mill };
  expect(await moveCostume.body(as(ivy, input))).toEqual({ hires: 1 });
  expect((await costumes())[0]?.branchId).toBe(mill);
});

test("the staff of a branch move and retire their own costumes only", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  const input = { costumeId: frock, branchId: mill };
  await expect(moveCostume.body(as(rosa, input))).rejects.toThrow("another branch");
  await expect(retireCostume.body(as(rosa, input))).rejects.toThrow("another branch");
});

test("a costume is retired with its hires", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  expect(await retireCostume.body(as(ivy, { costumeId: frock }))).toEqual({ hires: 2 });
  expect((await costumes()).map(({ code }) => code)).toEqual(["Q-002"]);
});

test("the office changes the rates of one branch", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  const input = { branchId: harbour, amount: 2 };
  expect(await changeRates.body(as(ada, input))).toEqual({ costumes: 1 });
  expect((await costumes()).map(({ dayRate }) => Number(dayRate))).toEqual([16.5, 4]);
});

test("a costume that comes back goes to the cleaner", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  await cleanReturned.operation.body({ newRecord: { costumeId: frock } } as never);
  expect((await costumes())[0]?.condition).toBe("CLEANING");
});

test("a costume is booked once for the same days", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { wardrobe: pglite } });
  const [first, last] = [new Date("2026-04-01"), new Date("2026-04-03")];
  const input = { costumeId: frock, customer: "Mummers", fromDate: first, toDate: last };
  expect((await bookHire.body(as(ivy, input))).hireId).toBeTruthy();
  expect(await bookHire.body(as(ivy, { ...input, fromDate: last }))).toEqual({ hireId: null });
});
