import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "borrowTool",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { toolId: t.uuid(), dueOn: t.date() },
  output: t.object({ loanId: t.uuid() }),
  body: async ({ input, caller }) => {
    if (caller === null) throw new Error("login required");
    return await getDB("shed")
      .transaction()
      .execute(async (trx) => {
        const taken = await trx
          .updateTable("Tool")
          .set({ status: "ON_LOAN" })
          .where("id", "=", input.toolId)
          .where("status", "=", "AVAILABLE")
          .returning("id")
          .executeTakeFirst();
        if (taken === undefined) throw new Error("tool is not available");
        const loan = await trx
          .insertInto("Loan")
          .values({ memberId: caller.id, toolId: input.toolId, dueOn: input.dueOn })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { loanId: loan.id };
      });
  },
});
