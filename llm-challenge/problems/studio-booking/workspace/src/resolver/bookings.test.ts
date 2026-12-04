import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import bookLesson from "./bookLesson";
import cancelBooking from "./cancelBooking";
import myBookings from "./myBookings";

const pglite = new PGlite();
const alder = "50000000-0000-4000-8000-000000000002";
const aiko = "00000000-0000-4000-8000-000000000001";
const ben = "00000000-0000-4000-8000-000000000002";
const coach = "00000000-0000-4000-8000-000000000101";
const yoga = "00000000-0000-4000-8000-000000000201";
const spin = "00000000-0000-4000-8000-000000000202";
const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

const as = (id: string) => {
  const caller = { id, type: "user", attributes: { role: "MEMBER", studioId: alder } } as never;
  return { caller, invoker: caller, env: {} };
};

beforeAll(async () => {
  await pglite.exec(pgliteSchema.kumo);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { kumo: pglite } });
  const db = getDB("kumo");
  for (const table of ["Payment", "Booking", "Lesson", "Instructor", "Member", "Studio"] as const) {
    await db.deleteFrom(table).execute();
  }
  await db
    .insertInto("Studio")
    .values({ id: alder, name: "Alder Studio", slug: "alder" })
    .execute();
  await db
    .insertInto("Member")
    .values([
      { id: aiko, name: "Aiko", email: "aiko@example.com", role: "MEMBER", studioId: alder },
      { id: ben, name: "Ben", email: "ben@example.com", role: "MEMBER", studioId: alder },
    ])
    .execute();
  await db
    .insertInto("Instructor")
    .values({ id: coach, studioId: alder, name: "Coach", hourlyRate: "3000.00" })
    .execute();
  await db
    .insertInto("Lesson")
    .values([
      {
        id: yoga,
        studioId: alder,
        instructorId: coach,
        code: "YOGA-1",
        title: "Yoga",
        startsAt: nextWeek,
        capacity: 10,
        price: "2500.00",
      },
      {
        id: spin,
        studioId: alder,
        instructorId: coach,
        code: "SPIN-1",
        title: "Spin",
        startsAt: nextWeek,
        capacity: 1,
        price: "2000.00",
      },
    ])
    .execute();
});

test("book, cancel, and book again", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { kumo: pglite } });

  const first = await bookLesson.body({ ...as(aiko), input: { lessonId: yoga } } as never);
  expect(first.result).toBe("BOOKED");
  const again = await bookLesson.body({ ...as(aiko), input: { lessonId: yoga } } as never);
  expect(again.result).toBe("ALREADY_BOOKED");

  const cancelled = await cancelBooking.body({
    ...as(aiko),
    input: { bookingId: first.bookingId },
  } as never);
  expect(cancelled.result).toBe("CANCELLED");
  const rebooked = await bookLesson.body({ ...as(aiko), input: { lessonId: yoga } } as never);
  expect(rebooked.result).toBe("BOOKED");

  const mine = await myBookings.body({ ...as(aiko), input: {} } as never);
  expect(mine.bookings.map(({ bookingId, status }) => ({ bookingId, status }))).toEqual(
    expect.arrayContaining([
      { bookingId: first.bookingId, status: "CANCELLED" },
      { bookingId: rebooked.bookingId, status: "ACTIVE" },
    ]),
  );
  expect(mine.bookings).toHaveLength(2);
});

test("a full lesson takes no more bookings", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { kumo: pglite } });

  expect((await bookLesson.body({ ...as(aiko), input: { lessonId: spin } } as never)).result).toBe(
    "BOOKED",
  );
  expect((await bookLesson.body({ ...as(ben), input: { lessonId: spin } } as never)).result).toBe(
    "FULL",
  );
});

test("an unknown lesson is unavailable", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { kumo: pglite } });

  const result = await bookLesson.body({
    ...as(aiko),
    input: { lessonId: "00000000-0000-4000-8000-000000000999" },
  } as never);
  expect(result.result).toBe("UNAVAILABLE");
});

test("members cancel only their own bookings", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { kumo: pglite } });

  const booked = await bookLesson.body({ ...as(aiko), input: { lessonId: yoga } } as never);
  const result = await cancelBooking.body({
    ...as(ben),
    input: { bookingId: booked.bookingId },
  } as never);
  expect(result.result).toBe("NOT_FOUND");
});
