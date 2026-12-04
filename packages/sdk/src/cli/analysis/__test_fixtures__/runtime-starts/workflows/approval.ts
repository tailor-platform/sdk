import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const sendReceipt = createWorkflowJob({
  name: "send-receipt",
  body: (input: { orderId: string }) => ({ sent: input.orderId }),
});

export const requestApproval = createWorkflowJob({
  name: "request-approval",
  body: (input: { orderId: string }) => ({ requested: input.orderId }),
});

export default createWorkflow({
  name: "approval",
  mainJob: requestApproval,
});
