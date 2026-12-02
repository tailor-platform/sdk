import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import { item } from "../tailordb/item";
import fulfillment from "../workflows/fulfillment";

export default createExecutor({
  name: "item-created",
  trigger: recordCreatedTrigger({ type: item }),
  operation: {
    kind: "workflow",
    workflow: fulfillment,
    args: () => ({ count: 1 }),
    invoker: "worker",
  },
});
