import { createWaitPoint, createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export const decision = createWaitPoint<
  { purchaseId: string },
  { approve: boolean; comment: string | null }
>("decision");

export const delivery = createWaitPoint<{ purchaseId: string }, { deliveredAt: string }>(
  "delivery",
);

export const askDirector = createWorkflowJob({
  name: "ask-director",
  body: async (input: { purchaseId: string }) => {
    const db = getDB("office");
    const director = await db
      .selectFrom("Person")
      .select("id")
      .where("director", "=", true)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("Message")
      .values({ personId: director.id, purchaseId: input.purchaseId, kind: "TO_DECIDE" })
      .execute();
  },
});

export const recordDecision = createWorkflowJob({
  name: "record-decision",
  body: async (input: { purchaseId: string; approve: boolean; comment: string | null }) => {
    await getDB("office")
      .transaction()
      .execute(async (trx) => {
        const { requestedById } = await trx
          .updateTable("Purchase")
          .set({ status: input.approve ? "APPROVED" : "REJECTED", comment: input.comment })
          .where("id", "=", input.purchaseId)
          .returning("requestedById")
          .executeTakeFirstOrThrow();
        await trx
          .insertInto("Message")
          .values({ personId: requestedById, purchaseId: input.purchaseId, kind: "DECIDED" })
          .execute();
      });
  },
});

export const placeOrder = createWorkflowJob({
  name: "place-order",
  body: async (input: { purchaseId: string }) => {
    const db = getDB("office");
    const { amount } = await db
      .selectFrom("Purchase")
      .select("amount")
      .where("id", "=", input.purchaseId)
      .executeTakeFirstOrThrow();
    const last = await db
      .selectFrom("PurchaseOrder")
      .select("number")
      .orderBy("number", "desc")
      .executeTakeFirst();
    const number = (last?.number ?? 0) + 1;
    await db
      .insertInto("PurchaseOrder")
      .values({ number, purchaseId: input.purchaseId, amount })
      .execute();
    return { number };
  },
});

export const recordDelivery = createWorkflowJob({
  name: "record-delivery",
  body: async (input: { purchaseId: string; deliveredAt: string }) => {
    await getDB("office")
      .updateTable("PurchaseOrder")
      .set({ deliveredAt: input.deliveredAt })
      .where("purchaseId", "=", input.purchaseId)
      .execute();
  },
});

export const approvePurchase = createWorkflowJob({
  name: "approve-purchase",
  body: async (input: { purchaseId: string }) => {
    askDirector.start({ purchaseId: input.purchaseId });
    const { approve, comment } = await decision.wait({ purchaseId: input.purchaseId });
    recordDecision.start({ purchaseId: input.purchaseId, approve, comment });
    if (!approve) return;
    placeOrder.start({ purchaseId: input.purchaseId });
    const { deliveredAt } = await delivery.wait({ purchaseId: input.purchaseId });
    recordDelivery.start({ purchaseId: input.purchaseId, deliveredAt });
  },
});

export default createWorkflow({ name: "purchase-approval", mainJob: approvePurchase });
