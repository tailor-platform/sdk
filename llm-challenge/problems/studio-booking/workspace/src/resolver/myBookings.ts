import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "myBookings",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  output: t.object({
    bookings: t.object(
      {
        bookingId: t.uuid(),
        lessonId: t.uuid(),
        title: t.string(),
        startsAt: t.datetime(),
        status: t.enum(["ACTIVE", "CANCELLED"]),
        paymentStatus: t.enum(["UNPAID", "PAID", "REFUNDED"]),
      },
      { array: true },
    ),
  }),
  body: async ({ caller }) => {
    if (caller === null) throw new Error("login required");
    const rows = await getDB("kumo")
      .selectFrom("Booking")
      .innerJoin("Lesson", "Lesson.id", "Booking.lessonId")
      .select([
        "Booking.id as bookingId",
        "Booking.lessonId as lessonId",
        "Lesson.title as title",
        "Lesson.startsAt as startsAt",
        "Booking.status as status",
        "Booking.paymentStatus as paymentStatus",
      ])
      .where("Booking.memberId", "=", caller.id)
      .orderBy("Lesson.startsAt", "desc")
      .orderBy("Booking.id", "asc")
      .execute();
    return { bookings: rows };
  },
});
