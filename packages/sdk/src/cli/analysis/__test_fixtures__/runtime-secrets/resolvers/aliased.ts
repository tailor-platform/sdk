import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager as secrets } from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "aliased",
  operation: "query",
  body: async () => ({ value: (await secrets.getSecret("payments", "aliased-key")) ?? "" }),
  output: t.object({ value: t.string() }),
});
