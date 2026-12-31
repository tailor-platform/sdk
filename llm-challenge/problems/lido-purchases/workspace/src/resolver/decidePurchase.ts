import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { decision } from "../workflow/purchaseApproval";

export default createResolver({
  name: "decidePurchase",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "role" }, "=", "DIRECTOR"]], permit: true }],
  invoker: "batch",
  input: { purchaseId: t.uuid(), approve: t.bool(), comment: t.string({ optional: true }) },
  output: t.object({ result: t.enum(["DECIDED", "CLOSED"]) }),
  body: async ({ input }) => {
    const purchase = await getDB("office")
      .selectFrom("Purchase")
      .select(["status", "executionId"])
      .where("id", "=", input.purchaseId)
      .executeTakeFirst();
    if (purchase?.status !== "WAITING" || !purchase.executionId) {
      return { result: "CLOSED" as const };
    }
    await decision.resolve(purchase.executionId, () => ({
      approve: input.approve,
      comment: input.comment ?? null,
    }));
    return { result: "DECIDED" as const };
  },
});
