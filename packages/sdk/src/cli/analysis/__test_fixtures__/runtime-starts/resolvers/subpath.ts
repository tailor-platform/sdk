import { createResolver, t } from "@tailor-platform/sdk";
import { workflow } from "@tailor-platform/sdk/runtime/workflow";

export default createResolver({
  name: "subpath",
  operation: "mutation",
  body: async () => ({ id: await workflow.startWorkflow("approval", { orderId: "1" }) }),
  output: t.object({ id: t.string() }),
});
