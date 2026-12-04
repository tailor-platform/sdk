import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const shipItem = createWorkflowJob({
  name: "ship-item",
  body: (input: { count: number }) => ({ shipped: input.count }),
});

export const packItem = createWorkflowJob({
  name: "pack-item",
  body: (input: { count: number }) => shipItem.start({ count: input.count }),
});

export default createWorkflow({
  name: "fulfillment",
  mainJob: packItem,
});
