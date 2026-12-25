import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "repairStatus",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { repairId: t.uuid() },
  output: t.object({
    status: t.string(),
    quote: t.decimal({ optional: true }),
    answerBy: t.datetime({ optional: true }),
  }),
  body: async ({ input }) => {
    return await getDB("shop")
      .selectFrom("Repair")
      .select(["status", "quote", "answerBy"])
      .where("id", "=", input.repairId)
      .executeTakeFirstOrThrow();
  },
});
