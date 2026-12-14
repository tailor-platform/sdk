import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { format } from "date-fns";

export const fetchDetails = createWorkflowJob({
  name: "fetch-details",
  body: (input: { orderId: string }) => {
    return { orderId: input.orderId, status: "found" };
  },
});

export const notifyUser = createWorkflowJob({
  name: "notify-user",
  body: (_input: { message: string; recipient: string }) => {
    const timestamp = format(new Date(), "yyyy-MM-dd HH:mm:ss");
    return { sent: true, timestamp };
  },
});

export const processOrder = createWorkflowJob({
  name: "process-order",
  body: (input: { orderId: string; userEmail: string }) => {
    const details = fetchDetails.start({ orderId: input.orderId });

    const notification = notifyUser.start({
      message: `Order ${input.orderId} processed`,
      recipient: input.userEmail,
    });

    return {
      orderId: input.orderId,
      status: details.status,
      notified: notification.sent,
      processedAt: notification.timestamp,
    };
  },
});

export default createWorkflow({
  name: "order-processing",
  mainJob: processOrder,
});
