import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { placeOrder } from "../tern-parts-client";

export default createResolver({
  name: "acceptQuote",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { repairId: t.uuid() },
  output: t.object({ orderId: t.string() }),
  body: async ({ input }) => {
    const db = getDB("shop");
    const repair = await db
      .selectFrom("Repair")
      .select(["id", "partCode", "quantity"])
      .where("id", "=", input.repairId)
      .where("status", "=", "QUOTED")
      .executeTakeFirst();
    if (repair === undefined) throw new Error("There is no quote to accept.");

    const { data } = await placeOrder({
      orderKey: crypto.randomUUID(),
      part: repair.partCode,
      quantity: repair.quantity,
    });
    const orderId = data?.orderId;
    if (!orderId) throw new Error("The parts could not be ordered. Please call the shop.");

    await db
      .updateTable("Repair")
      .set({ status: "PARTS_ORDERED" })
      .where("id", "=", repair.id)
      .execute();
    await db.insertInto("Message").values({ repairId: repair.id, kind: "PARTS_ORDERED" }).execute();
    return { orderId };
  },
});
