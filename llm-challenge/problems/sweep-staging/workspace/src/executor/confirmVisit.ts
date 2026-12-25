import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import { visit } from "../db/visit";
import { textAboutVisit } from "../send-text";

export default createExecutor({
  name: "confirm-visit",
  trigger: recordCreatedTrigger({ type: visit }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ newRecord, env }) => {
      await textAboutVisit(newRecord.id, "CONFIRMATION", env.SITE_URL);
    },
  },
});
