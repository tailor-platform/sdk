import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "pressBalance",
  operation: "query",
  permission: [{ conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true }],
  input: { growerId: t.uuid() },
  output: t.object({ millilitres: t.int() }),
  body: async ({ input }) => {
    const db = getDB("press");
    const grower = await db
      .selectFrom("Grower")
      .select("pressCredit")
      .where("id", "=", input.growerId)
      .executeTakeFirstOrThrow();
    const earned = await db
      .selectFrom("CreditEntry")
      .select((eb) => eb.fn.sum("millilitres").as("millilitres"))
      .where("growerId", "=", input.growerId)
      .executeTakeFirst();
    return { millilitres: grower.pressCredit + Number(earned?.millilitres ?? 0) };
  },
});
