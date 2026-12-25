import { createExecutor, scheduleTrigger } from "@tailor-platform/sdk";
import { getDB as getFleetDB } from "../../../apps/booking/generated/db";
import { getDB } from "../generated/db";

export default createExecutor({
  name: "close-day",
  description: "Writes the seats booked today to the ledger, shortly before midnight UTC",
  trigger: scheduleTrigger({ cron: "55 23 * * *" }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async () => {
      const day = new Date(new Date().toISOString().slice(0, 10));
      const { booked } = await getFleetDB("fleet")
        .selectFrom("Booking")
        .select((eb) => eb.fn.sum("seats").as("booked"))
        .where("createdAt", ">=", day)
        .where("createdAt", "<", new Date(day.getTime() + 86_400_000))
        .executeTakeFirstOrThrow();
      const seats = Number(booked ?? 0);
      await getDB("ledger")
        .insertInto("DailyTotal")
        .values({ day, seats })
        .onConflict((oc) => oc.column("day").doUpdateSet({ seats, updatedAt: new Date() }))
        .execute();
    },
  },
});
