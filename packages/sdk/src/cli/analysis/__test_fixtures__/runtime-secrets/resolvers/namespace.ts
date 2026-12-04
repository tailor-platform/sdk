import { createResolver, t } from "@tailor-platform/sdk";
import * as runtime from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "namespace",
  operation: "query",
  body: async () => ({
    value: (await runtime.secretmanager.getSecret("payments", "namespace-key")) ?? "",
  }),
  output: t.object({ value: t.string() }),
});
