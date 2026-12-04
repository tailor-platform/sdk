import { createResolver, t } from "@tailor-platform/sdk";

type Platform = {
  tailor: {
    secretmanager: { getSecret(vault: string, name: string): Promise<string | undefined> };
  };
};

export default createResolver({
  name: "globalService",
  operation: "query",
  body: async () => {
    const { secretmanager } = (globalThis as unknown as Platform).tailor;
    return { value: (await secretmanager.getSecret("payments", "global-key")) ?? "" };
  },
  output: t.object({ value: t.string() }),
});
