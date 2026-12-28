import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "depotTotals",
  operation: "query",
  description: "The parcels each depot has handed out, for the board that every depot shows.",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  invoker: "batch",
  output: t.object({ depot: t.string(), parcels: t.int() }, { array: true }),
  body: async () => {
    const rows = await getDB("share")
      .selectFrom("Handout")
      .select(["depot", (eb) => eb.fn.sum<number>("parcels").as("parcels")])
      .groupBy("depot")
      .orderBy("depot")
      .execute();
    return rows.map((row) => ({ depot: row.depot, parcels: Number(row.parcels) }));
  },
});
