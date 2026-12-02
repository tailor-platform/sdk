import { createResolver, t } from "@tailor-platform/sdk";
import { workflow } from "@tailor-platform/sdk/runtime";

const { startWorkflow } = workflow;

export default createResolver({
  name: "destructured",
  operation: "mutation",
  body: async () => ({ id: await startWorkflow("approval", { orderId: "1" }) }),
  output: t.object({ id: t.string() }),
});
