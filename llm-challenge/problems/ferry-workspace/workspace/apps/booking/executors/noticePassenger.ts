import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import { booking } from "../db/booking";
import { getDB } from "../generated/db";

export default createExecutor({
  name: "notice-passenger",
  description: "Sets when the passenger of a new booking is sent the boarding notice",
  trigger: recordCreatedTrigger({ type: booking }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ newRecord, env }) => {
      const { departsAt } = await getDB("fleet")
        .selectFrom("Sailing")
        .select("departsAt")
        .where("id", "=", newRecord.sailingId)
        .executeTakeFirstOrThrow();
      await getDB("fleet")
        .updateTable("Booking")
        .set({ noticeAt: new Date(departsAt.getTime() - env.NOTICE_HOURS * 3_600_000) })
        .where("id", "=", newRecord.id)
        .execute();
    },
  },
});
