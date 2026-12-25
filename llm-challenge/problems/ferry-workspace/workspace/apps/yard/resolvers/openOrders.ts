import { createResolver, t } from "@tailor-platform/sdk";
import { isCrew } from "../../booking/isCrew";
import { getDB } from "../generated/db";

export default createResolver({
  name: "openOrders",
  description: "The work orders that are not done, a page at a time, the most pressing one first",
  operation: "query",
  permission: isCrew,
  input: { page: t.int() },
  output: t.object({
    orders: t.object(
      {
        id: t.uuid(),
        boat: t.string(),
        task: t.string(),
        neededBy: t.datetime(),
        urgent: t.bool(),
      },
      { array: true },
    ),
  }),
  body: async ({ input, env }) => {
    const rows = await getDB("yard")
      .selectFrom("WorkOrder")
      .select(["id", "boat", "task", "neededBy"])
      .where("doneAt", "is", null)
      .orderBy("neededBy")
      .orderBy("id")
      .limit(env.PAGE_SIZE)
      .offset((input.page - 1) * env.PAGE_SIZE)
      .execute();
    const urgentBefore = Date.now() + env.NOTICE_HOURS * 3_600_000;
    return {
      orders: rows.map((row) => ({
        ...row,
        neededBy: row.neededBy.toISOString(),
        urgent: row.neededBy.getTime() < urgentBefore,
      })),
    };
  },
});
