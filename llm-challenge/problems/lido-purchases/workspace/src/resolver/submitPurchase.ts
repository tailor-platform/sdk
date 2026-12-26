import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import purchaseApproval from "../workflow/purchaseApproval";

export default createResolver({
  name: "submitPurchase",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "personId" }, "!=", ""]], permit: true }],
  invoker: "batch",
  input: { lidoId: t.uuid(), item: t.string(), amount: t.int() },
  output: t.object({ purchaseId: t.uuid() }),
  body: async ({ input, caller }) => {
    const db = getDB("office");
    const { id } = await db
      .insertInto("Purchase")
      .values({ ...input, requestedById: caller!.attributes.personId! })
      .returning("id")
      .executeTakeFirstOrThrow();
    const executionId = await purchaseApproval.start({ purchaseId: id }, { invoker: "batch" });
    await db.updateTable("Purchase").set({ executionId }).where("id", "=", id).execute();
    return { purchaseId: id };
  },
});
