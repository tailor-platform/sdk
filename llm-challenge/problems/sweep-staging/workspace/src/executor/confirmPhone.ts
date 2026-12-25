import { createExecutor, recordUpdatedTrigger } from "@tailor-platform/sdk";
import { customer } from "../db/customer";
import { sendToCustomer } from "../send-text";

export default createExecutor({
  name: "confirm-phone",
  trigger: recordUpdatedTrigger({
    type: customer,
    condition: ({ newRecord, oldRecord }) => newRecord.phone !== oldRecord.phone,
  }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ newRecord }) => {
      await sendToCustomer(
        newRecord.phone,
        `Dear ${newRecord.name}, from now on we text you at this number.`,
      );
    },
  },
});
