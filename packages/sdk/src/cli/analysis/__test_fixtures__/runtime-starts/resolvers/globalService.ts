import { createResolver, t } from "@tailor-platform/sdk";

type Platform = {
  tailor: { workflow: { startWorkflow(name: string, arg: unknown): Promise<string> } };
};

export default createResolver({
  name: "globalService",
  operation: "mutation",
  body: async () => {
    const { workflow } = (globalThis as unknown as Platform).tailor;
    return { id: await workflow.startWorkflow("approval", { orderId: "1" }) };
  },
  output: t.object({ id: t.string() }),
});
