import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { getDB as getFleetDB } from "../apps/booking/generated/db";
import { pgliteSchema as fleetSchema } from "../apps/booking/generated/db.pglite";
import bookSeats from "../apps/booking/resolvers/bookSeats";
import sailingBoard from "../apps/booking/resolvers/sailingBoard";
import repeatOrder from "../apps/yard/executors/repeatOrder";
import { getDB as getYardDB } from "../apps/yard/generated/db";
import { pgliteSchema as yardSchema } from "../apps/yard/generated/db.pglite";
import closeDay from "../ops/nightly/executors/closeDay";
import { getDB as getLedgerDB } from "../ops/nightly/generated/db";
import { pgliteSchema as ledgerSchema } from "../ops/nightly/generated/db.pglite";

const pglite = new PGlite();
const mockDB = () =>
  mockTailordbWithPGlite({ namespaces: { fleet: pglite, yard: pglite, ledger: pglite } });
const hour = 3_600_000;

beforeAll(async () => {
  await pglite.exec(fleetSchema.fleet);
  await pglite.exec(yardSchema.yard);
  await pglite.exec(ledgerSchema.ledger);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockDB();
  await getFleetDB("fleet").deleteFrom("Booking").execute();
  await getFleetDB("fleet").deleteFrom("Sailing").execute();
  await getYardDB("yard").deleteFrom("WorkOrder").execute();
  await getLedgerDB("ledger").deleteFrom("DailyTotal").execute();
  await getFleetDB("fleet")
    .insertInto("Sailing")
    .values(
      [1, 5, 9].map((hours) => ({
        code: `PF-${hours}`,
        route: "Pebblewick - Skerry",
        boat: "Marram",
        departsAt: new Date(Date.now() + hours * hour),
        seats: 10,
      })),
    )
    .execute();
});

const book = async (sailingCode: string, seats: number) =>
  await bookSeats.body({ input: { sailingCode, passenger: "Ada Finch", seats } } as never);

test("a sailing is booked until its seats are gone", async () => {
  using _db = mockDB();

  expect(await book("PF-5", 7)).toEqual({ status: "BOOKED" });
  expect(await book("PF-5", 4)).toEqual({ status: "FULL" });
  expect(await book("PF-5", 3)).toEqual({ status: "BOOKED" });
});

test("the board shows a page of sailings with the seats left", async () => {
  using _db = mockDB();
  await book("PF-5", 4);

  const board = await sailingBoard.body({
    input: { page: 1 },
    env: { PAGE_SIZE: 2, NOTICE_HOURS: 2 },
  } as never);

  expect(board.sailings).toMatchObject([
    { code: "PF-1", seatsLeft: 10, listClosed: true },
    { code: "PF-5", seatsLeft: 6, listClosed: false },
  ]);
});

test("a work order that repeats opens the next one", async () => {
  using _db = mockDB();
  const { id } = await getYardDB("yard")
    .insertInto("WorkOrder")
    .values({
      boat: "Marram",
      task: "Change the oil",
      neededBy: new Date("2026-06-01T08:00:00Z"),
      repeatDays: 30,
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  await repeatOrder.operation.body({ success: true, result: { workOrderId: id } } as never);

  const orders = await getYardDB("yard")
    .selectFrom("WorkOrder")
    .select(["task", "neededBy"])
    .orderBy("neededBy")
    .execute();
  expect(orders).toEqual([
    { task: "Change the oil", neededBy: new Date("2026-06-01T08:00:00Z") },
    { task: "Change the oil", neededBy: new Date("2026-07-01T08:00:00Z") },
  ]);
});

test("closing the day writes the seats booked today, once", async () => {
  using _db = mockDB();
  await book("PF-5", 4);
  await closeDay.operation.body();
  await book("PF-9", 2);
  await closeDay.operation.body();

  const totals = await getLedgerDB("ledger").selectFrom("DailyTotal").select("seats").execute();
  expect(totals).toEqual([{ seats: 6 }]);
});
