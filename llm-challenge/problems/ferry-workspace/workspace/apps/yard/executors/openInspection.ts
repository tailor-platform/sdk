import { createExecutor, scheduleTrigger } from "@tailor-platform/sdk";

export default createExecutor({
  name: "open-inspection",
  description: "Opens the weekly inspection of the slipway every Monday",
  trigger: scheduleTrigger({ cron: "0 5 * * 1" }),
  operation: {
    kind: "graphql",
    invoker: "batch",
    query: `mutation ($input: WorkOrderCreateInput!) { createWorkOrder(input: $input) { id } }`,
    variables: () => ({
      input: {
        boat: "Slipway",
        task: "Weekly inspection",
        neededBy: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      },
    }),
  },
});
