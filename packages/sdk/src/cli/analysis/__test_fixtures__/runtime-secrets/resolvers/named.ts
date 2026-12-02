import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "named",
  operation: "query",
  body: async () => ({ value: (await secretmanager.getSecret("payments", "api-key")) ?? "" }),
  output: t.object({ value: t.string() }),
});
