import { createExecutor, resolverExecutedTrigger } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import signOff from "../resolvers/signOff";

export default createExecutor({
  name: "close-bookings",
  description: "Closes the bookings of a sailing that was signed off",
  trigger: resolverExecutedTrigger({ resolver: signOff, condition: (args) => args.success }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async (args) => {
      if (!args.success) return;
      await getDB("fleet")
        .updateTable("Booking")
        .set({ closedAt: new Date() })
        .where("sailingId", "=", args.result.sailingId)
        .execute();
    },
  },
});
