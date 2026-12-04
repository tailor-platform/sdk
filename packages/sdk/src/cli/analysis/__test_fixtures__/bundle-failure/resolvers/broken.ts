import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "broken",
  operation: "query",
  body: async () => {
    const helper = await import("./missing-helper");
    return { value: String(helper) };
  },
  output: t.object({ value: t.string() }),
});
