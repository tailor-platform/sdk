import { createResolver, t } from "@tailor-platform/sdk";
import { countOrders } from "../../shared-lib/queries";

export default createResolver({
  name: "sharedOrders",
  operation: "query",
  body: async () => ({ count: await countOrders() }),
  output: t.object({ count: t.int() }),
});
