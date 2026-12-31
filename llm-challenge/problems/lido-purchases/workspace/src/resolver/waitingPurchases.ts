import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "waitingPurchases",
  operation: "query",
  permission: [{ conditions: [[{ user: "role" }, "=", "DIRECTOR"]], permit: true }],
  invoker: "batch",
  output: t.object(
    {
      id: t.uuid(),
      lido: t.string(),
      requestedBy: t.string(),
      item: t.string(),
      amount: t.int(),
    },
    { array: true },
  ),
  body: async () =>
    await getDB("office")
      .selectFrom("Purchase")
      .innerJoin("Lido", "Lido.id", "Purchase.lidoId")
      .innerJoin("Person", "Person.id", "Purchase.requestedById")
      .select([
        "Purchase.id",
        "Lido.name as lido",
        "Person.name as requestedBy",
        "Purchase.item",
        "Purchase.amount",
      ])
      .where("Purchase.status", "=", "WAITING")
      .orderBy("Purchase.createdAt")
      .execute(),
});
