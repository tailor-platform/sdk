import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import { workOrder } from "../db/workOrder";
import { getDB } from "../generated/db";

export default createExecutor({
  name: "notice-foreman",
  description: "Sets when the foreman is reminded of a new work order",
  trigger: recordCreatedTrigger({ type: workOrder }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ newRecord, env }) => {
      const neededBy = new Date(newRecord.neededBy).getTime();
      await getDB("yard")
        .updateTable("WorkOrder")
        .set({ noticeAt: new Date(neededBy - env.NOTICE_HOURS * 3_600_000) })
        .where("id", "=", newRecord.id)
        .execute();
    },
  },
});
