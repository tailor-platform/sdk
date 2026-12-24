import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

type Weighing = {
  ticket: string;
  growerId: string;
  variety: string;
  kilos: number;
  brix: string;
  at: string;
};

export default createExecutor({
  name: "weighbridge",
  description: "Records each message of the weighbridge as a delivery",
  trigger: incomingWebhookTrigger<{ body: Weighing }>(),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ body }) => {
      await getDB("press")
        .insertInto("Delivery")
        .values({
          growerId: body.growerId,
          ticket: body.ticket,
          variety: body.variety,
          kilos: body.kilos,
          brix: body.brix,
          deliveredAt: new Date(body.at),
        })
        .execute();
    },
  },
});
