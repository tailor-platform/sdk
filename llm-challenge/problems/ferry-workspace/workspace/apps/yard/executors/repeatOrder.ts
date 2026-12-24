import { createExecutor, resolverExecutedTrigger } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import signOff from "../resolvers/signOff";

export default createExecutor({
  name: "repeat-order",
  description: "Opens the next work order after one that repeats was signed off",
  trigger: resolverExecutedTrigger({ resolver: signOff, condition: (args) => args.success }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async (args) => {
      if (!args.success) return;
      const { boat, task, neededBy, repeatDays } = await getDB("yard")
        .selectFrom("WorkOrder")
        .select(["boat", "task", "neededBy", "repeatDays"])
        .where("id", "=", args.result.workOrderId)
        .executeTakeFirstOrThrow();
      if (repeatDays === null) return;
      await getDB("yard")
        .insertInto("WorkOrder")
        .values({
          boat,
          task,
          neededBy: new Date(neededBy.getTime() + repeatDays * 86_400_000),
          repeatDays,
        })
        .execute();
    },
  },
});
