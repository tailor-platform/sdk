import { createResolver, t } from "@tailor-platform/sdk";

const vendorClient = {
  getSecret: async (vault: string, name: string) => `${vault}:${name}`,
};

export default createResolver({
  name: "vendor",
  operation: "query",
  body: async () => ({ value: await vendorClient.getSecret("payments", "vendor-key") }),
  output: t.object({ value: t.string() }),
});
