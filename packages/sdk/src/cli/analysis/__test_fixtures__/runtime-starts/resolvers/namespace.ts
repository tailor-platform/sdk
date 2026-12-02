import { createResolver, t } from "@tailor-platform/sdk";
import * as runtime from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "namespace",
  operation: "mutation",
  body: async () => ({ id: await runtime.workflow.startWorkflow("approval", { orderId: "1" }) }),
  output: t.object({ id: t.string() }),
});
