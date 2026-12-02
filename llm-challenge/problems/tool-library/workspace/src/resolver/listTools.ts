import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "listTools",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  output: t.object({
    tools: t.object(
      {
        id: t.uuid(),
        name: t.string(),
        available: t.bool(),
      },
      { array: true },
    ),
  }),
  body: async () => {
    const tools = await getDB("shed")
      .selectFrom("Tool")
      .select(["id", "name", "status"])
      .where("status", "<>", "RETIRED")
      .orderBy("name", "asc")
      .execute();
    return {
      tools: tools.map(({ id, name, status }) => ({ id, name, available: status === "AVAILABLE" })),
    };
  },
});
