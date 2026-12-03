import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "returnTool",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { loanId: t.uuid() },
  output: t.object({ loanId: t.uuid() }),
  body: async ({ input, caller }) => {
    if (caller === null) throw new Error("login required");
    return await getDB("shed")
      .transaction()
      .execute(async (trx) => {
        const loan = await trx
          .updateTable("Loan")
          .set({ returnedAt: new Date() })
          .where("id", "=", input.loanId)
          .where("memberId", "=", caller.id)
          .where("returnedAt", "is", null)
          .returning(["id", "toolId"])
          .executeTakeFirst();
        if (loan === undefined) throw new Error("no open loan");
        await trx
          .updateTable("Tool")
          .set({ status: "AVAILABLE" })
          .where("id", "=", loan.toolId)
          .execute();
        return { loanId: loan.id };
      });
  },
});
