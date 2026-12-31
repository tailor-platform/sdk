import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "changeRates",
  description: "Adds an amount to the day rate of every costume of a branch",
  operation: "mutation",
  permission: [{ conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true }],
  invoker: "batch",
  input: { branchId: t.uuid(), amount: t.int().description("Whole pounds, negative to lower") },
  output: t.object({ costumes: t.int().description("The number of costumes that changed") }),
  body: async ({ input }) => {
    const { numUpdatedRows } = await getDB("wardrobe")
      .updateTable("Costume")
      .set((eb) => ({ dayRate: eb("dayRate", "+", String(input.amount)) }))
      .where("branchId", "=", input.branchId)
      .executeTakeFirstOrThrow();
    return { costumes: Number(numUpdatedRows) };
  },
});
