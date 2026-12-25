import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { isCrew } from "../isCrew";

export default createResolver({
  name: "bookSeats",
  description: "Books seats on a sailing for a passenger",
  operation: "mutation",
  permission: isCrew,
  invoker: "batch",
  input: { sailingCode: t.string(), passenger: t.string(), seats: t.int() },
  output: t.object({ status: t.enum(["BOOKED", "FULL"]) }),
  body: async ({ input }) =>
    await getDB("fleet")
      .transaction()
      .execute(async (trx) => {
        const sailing = await trx
          .selectFrom("Sailing")
          .select(["id", "seats"])
          .where("code", "=", input.sailingCode)
          .where("signedOffAt", "is", null)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const { booked } = await trx
          .selectFrom("Booking")
          .select((eb) => eb.fn.sum("seats").as("booked"))
          .where("sailingId", "=", sailing.id)
          .executeTakeFirstOrThrow();
        if (Number(booked ?? 0) + input.seats > sailing.seats) return { status: "FULL" as const };
        await trx
          .insertInto("Booking")
          .values({ sailingId: sailing.id, passenger: input.passenger, seats: input.seats })
          .execute();
        return { status: "BOOKED" as const };
      }),
});
