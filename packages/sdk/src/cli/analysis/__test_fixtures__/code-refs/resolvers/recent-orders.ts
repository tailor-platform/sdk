import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime";

type Query = {
  with(name: string, build: (query: Query) => unknown): Query;
  selectFrom(table: string): Query;
  execute(): Promise<unknown[]>;
};

const query = (globalThis as unknown as { query: Query }).query;

export default createResolver({
  name: "recentOrders",
  operation: "query",
  body: async () => {
    const token = await secretmanager.getSecret("undeclared-vault", "api-token");
    const rows = await query
      .with("recent", (q) => q.selectFrom("Order"))
      .selectFrom("recent")
      .execute();
    return { count: rows.length + (token?.length ?? 0) };
  },
  output: t.object({ count: t.int() }),
});
