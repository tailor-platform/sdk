import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager, workflow } from "@tailor-platform/sdk/runtime";

type Query = {
  selectFrom(table: string): Query;
  insertInto(table: string): Query;
  execute(): Promise<unknown[]>;
};

const query = (globalThis as unknown as { query: Query }).query;

export default createResolver({
  name: "saveItem",
  operation: "mutation",
  body: async () => {
    const token = await secretmanager.getSecret("vault", "api-key");
    const rows = await query.selectFrom("Item").execute();
    await query.insertInto("Item").execute();
    await workflow.startWorkflow("fulfillment", { count: rows.length });
    return { saved: token !== undefined };
  },
  output: t.object({ saved: t.bool() }),
});
