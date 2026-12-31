import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "moveCostume",
  description: "Hands a costume over to another branch, with the hires that are still to come",
  operation: "mutation",
  permission: [
    { conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true },
    { conditions: [[{ user: "role" }, "=", "BRANCH"]], permit: true },
  ],
  invoker: "batch",
  input: { costumeId: t.uuid(), branchId: t.uuid() },
  output: t.object({ hires: t.int().description("The number of hires that moved along") }),
  body: async ({ input, caller }) => {
    return await getDB("wardrobe")
      .transaction()
      .execute(async (trx) => {
        const costume = await trx
          .selectFrom("Costume")
          .select("branchId")
          .where("id", "=", input.costumeId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        if (
          caller?.attributes.role === "BRANCH" &&
          costume.branchId !== caller.attributes.branchId
        ) {
          throw new Error("The costume belongs to another branch.");
        }
        await trx
          .updateTable("Costume")
          .set({ branchId: input.branchId })
          .where("id", "=", input.costumeId)
          .execute();
        const { numUpdatedRows } = await trx
          .updateTable("Hire")
          .set({ branchId: input.branchId })
          .where("costumeId", "=", input.costumeId)
          .where("status", "=", "BOOKED")
          .executeTakeFirstOrThrow();
        return { hires: Number(numUpdatedRows) };
      });
  },
});
