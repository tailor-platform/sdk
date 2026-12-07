import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "cancelBooking",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { bookingId: t.uuid() },
  output: t.object({ result: t.enum(["CANCELLED", "NOT_FOUND"]) }),
  body: async ({ input, caller }) => {
    if (caller === null) throw new Error("login required");
    const cancelled = await getDB("kumo")
      .updateTable("Booking")
      .set({ status: "CANCELLED", cancelledAt: new Date() })
      .where("id", "=", input.bookingId)
      .where("memberId", "=", caller.id)
      .where("status", "=", "ACTIVE")
      .returning("id")
      .executeTakeFirst();
    return { result: cancelled === undefined ? ("NOT_FOUND" as const) : ("CANCELLED" as const) };
  },
});
