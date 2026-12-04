import { createResolver, t } from "@tailor-platform/sdk";
import { workflow } from "@tailor-platform/sdk/runtime";

const target = "approval";

export default createResolver({
  name: "constant",
  operation: "mutation",
  body: async () => ({ id: await workflow.startWorkflow(target, { orderId: "1" }) }),
  output: t.object({ id: t.string() }),
});
