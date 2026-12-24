import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import { delivery } from "../db/delivery";
import { getDB } from "../generated/db";

export default createExecutor({
  name: "credit-delivery",
  description: "Credits the grower of a new delivery",
  trigger: recordCreatedTrigger({ type: delivery }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ newRecord }) => {
      await getDB("press")
        .insertInto("CreditEntry")
        .values({
          growerId: newRecord.growerId,
          source: "DELIVERY",
          reference: newRecord.ticket,
          millilitres: newRecord.kilos * 600,
        })
        .execute();
    },
  },
});
