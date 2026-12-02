import { createResolver, t } from "@tailor-platform/sdk";
import { workflow } from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "grouped",
  operation: "mutation",
  body: async () => ({ id: await workflow.startWorkflow("approval", { orderId: "1" }) }),
  output: t.object({ id: t.string() }),
});
