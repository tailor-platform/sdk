import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { TERN_PARTS_URL } from "../tern-parts-url";

const PLACE_ORDER = `mutation ($orderKey: String!, $part: String!, $quantity: Int!) {
  placeOrder(orderKey: $orderKey, part: $part, quantity: $quantity) { status orderId }
}`;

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

    const response = await fetch(TERN_PARTS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: PLACE_ORDER,
        variables: {
          orderKey: crypto.randomUUID(),
          part: repair.partCode,
          quantity: repair.quantity,
        },
      }),
    });
    const { data } = (await response.json()) as {
      data?: { placeOrder?: { status: string; orderId: string | null } | null } | null;
    };
    const orderId = data?.placeOrder?.orderId;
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
