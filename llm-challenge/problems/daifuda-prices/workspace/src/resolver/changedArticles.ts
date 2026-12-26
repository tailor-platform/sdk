import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "changedArticles",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  input: { since: t.datetime() },
  output: t.object(
    { code: t.string(), name: t.string(), price: t.decimal(), updatedAt: t.datetime() },
    { array: true },
  ),
  body: async ({ input }) => {
    return await getDB("stock")
      .selectFrom("Article")
      .select(["code", "name", "price", "updatedAt"])
      .where("updatedAt", ">", new Date(input.since))
      .orderBy("updatedAt", "asc")
      .execute();
  },
});
