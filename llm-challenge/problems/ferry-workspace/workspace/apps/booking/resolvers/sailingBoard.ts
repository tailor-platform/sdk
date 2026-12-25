import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { isCrew } from "../isCrew";

export default createResolver({
  name: "sailingBoard",
  description: "The sailings that have not left yet, a page at a time, the next one first",
  operation: "query",
  permission: isCrew,
  input: { page: t.int() },
  output: t.object({
    sailings: t.object(
      { code: t.string(), departsAt: t.datetime(), seatsLeft: t.int(), listClosed: t.bool() },
      { array: true },
    ),
  }),
  body: async ({ input, env }) => {
    const rows = await getDB("fleet")
      .selectFrom("Sailing")
      .leftJoin("Booking", "Booking.sailingId", "Sailing.id")
      .select((eb) => [
        "Sailing.code",
        "Sailing.departsAt",
        "Sailing.seats",
        eb.fn.sum("Booking.seats").as("booked"),
      ])
      .where("Sailing.signedOffAt", "is", null)
      .groupBy(["Sailing.id", "Sailing.code", "Sailing.departsAt", "Sailing.seats"])
      .orderBy("Sailing.departsAt")
      .orderBy("Sailing.code")
      .limit(env.PAGE_SIZE)
      .offset((input.page - 1) * env.PAGE_SIZE)
      .execute();
    const closesBefore = Date.now() + env.NOTICE_HOURS * 3_600_000;
    return {
      sailings: rows.map((row) => ({
        code: row.code,
        departsAt: row.departsAt.toISOString(),
        seatsLeft: row.seats - Number(row.booked ?? 0),
        listClosed: row.departsAt.getTime() < closesBefore,
      })),
    };
  },
});
