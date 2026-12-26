import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "bookHire",
  description: "Books a costume for a customer, unless another hire has it on one of the days",
  operation: "mutation",
  permission: [
    { conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true },
    { conditions: [[{ user: "role" }, "=", "BRANCH"]], permit: true },
  ],
  input: {
    costumeId: t.uuid(),
    customer: t.string(),
    fromDate: t.date({ as: "date" }),
    toDate: t.date({ as: "date" }),
  },
  output: t.object({
    hireId: t.uuid({ optional: true }).description("Empty when the costume is taken"),
  }),
  // Runs as the caller, whose permissions decide which costumes can be booked.
  body: async ({ input }) => {
    return await getDB("wardrobe")
      .transaction()
      .execute(async (trx) => {
        const costume = await trx
          .selectFrom("Costume")
          .select("branchId")
          .where("id", "=", input.costumeId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const taken = await trx
          .selectFrom("Hire")
          .select("id")
          .where("costumeId", "=", input.costumeId)
          .where("status", "!=", "BACK")
          .where("fromDate", "<=", input.toDate)
          .where("toDate", ">=", input.fromDate)
          .executeTakeFirst();
        if (taken) return { hireId: null };
        const hire = await trx
          .insertInto("Hire")
          .values({ ...input, branchId: costume.branchId })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { hireId: hire.id };
      });
  },
});
