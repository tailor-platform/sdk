import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "retireCostume",
  description: "Deletes a costume that is worn out, with its hires",
  operation: "mutation",
  permission: [
    { conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true },
    { conditions: [[{ user: "role" }, "=", "BRANCH"]], permit: true },
  ],
  invoker: "batch",
  input: { costumeId: t.uuid() },
  output: t.object({ hires: t.int().description("The number of hires that were deleted") }),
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
        const { numDeletedRows } = await trx
          .deleteFrom("Hire")
          .where("costumeId", "=", input.costumeId)
          .executeTakeFirstOrThrow();
        await trx.deleteFrom("Costume").where("id", "=", input.costumeId).execute();
        return { hires: Number(numDeletedRows) };
      });
  },
});
