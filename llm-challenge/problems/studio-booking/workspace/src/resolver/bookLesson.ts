import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "bookLesson",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { lessonId: t.uuid() },
  output: t.object({
    result: t.enum(["BOOKED", "FULL", "ALREADY_BOOKED", "UNAVAILABLE"]),
    bookingId: t.uuid({ optional: true }),
  }),
  body: async ({ input, caller }) => {
    if (caller === null) throw new Error("login required");
    return await getDB("kumo")
      .transaction()
      .execute(async (trx) => {
        const lesson = await trx
          .selectFrom("Lesson")
          .select(["id", "studioId", "capacity"])
          .where("id", "=", input.lessonId)
          .executeTakeFirst();
        if (lesson === undefined) return { result: "UNAVAILABLE" as const };
        const active = await trx
          .selectFrom("Booking")
          .select("memberId")
          .where("lessonId", "=", lesson.id)
          .where("status", "=", "ACTIVE")
          .execute();
        if (active.some((booking) => booking.memberId === caller.id)) {
          return { result: "ALREADY_BOOKED" as const };
        }
        if (active.length >= lesson.capacity) return { result: "FULL" as const };
        const booking = await trx
          .insertInto("Booking")
          .values({ studioId: lesson.studioId, lessonId: lesson.id, memberId: caller.id })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { result: "BOOKED" as const, bookingId: booking.id };
      });
  },
});
