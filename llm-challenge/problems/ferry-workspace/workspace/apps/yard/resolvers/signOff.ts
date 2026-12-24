import { createResolver, t } from "@tailor-platform/sdk";
import { isCrew } from "../../booking/isCrew";
import { getDB } from "../generated/db";

export default createResolver({
  name: "signOff",
  description: "Signs a work order off once the work is done",
  operation: "mutation",
  permission: isCrew,
  input: { workOrderId: t.uuid() },
  output: t.object({ workOrderId: t.uuid() }),
  body: async ({ input }) => {
    const { id } = await getDB("yard")
      .updateTable("WorkOrder")
      .set({ doneAt: new Date() })
      .where("id", "=", input.workOrderId)
      .where("doneAt", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
    return { workOrderId: id };
  },
});
