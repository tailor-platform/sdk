import { createResolver, t } from "@tailor-platform/sdk";
import { workflow } from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "dynamic",
  operation: "mutation",
  body: async (context) => ({
    id: await workflow.startWorkflow(context.input.name, { orderId: "1" }),
  }),
  input: { name: t.string() },
  output: t.object({ id: t.string() }),
});
