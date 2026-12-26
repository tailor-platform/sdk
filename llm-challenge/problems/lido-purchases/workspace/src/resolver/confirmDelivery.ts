import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { delivery } from "../workflow/purchaseApproval";

export default createResolver({
  name: "confirmDelivery",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "personId" }, "!=", ""]], permit: true }],
  invoker: "batch",
  input: { purchaseId: t.uuid() },
  output: t.object({ result: t.enum(["DONE", "REFUSED"]) }),
  body: async ({ input, caller }) => {
    const purchase = await getDB("office")
      .selectFrom("Purchase")
      .innerJoin("PurchaseOrder", "PurchaseOrder.purchaseId", "Purchase.id")
      .select("Purchase.executionId")
      .where("Purchase.id", "=", input.purchaseId)
      .where("Purchase.requestedById", "=", caller!.attributes.personId!)
      .where("PurchaseOrder.deliveredAt", "is", null)
      .executeTakeFirst();
    if (!purchase?.executionId) return { result: "REFUSED" as const };
    await delivery.resolve(purchase.executionId, () => ({
      deliveredAt: new Date().toISOString(),
    }));
    return { result: "DONE" as const };
  },
});
