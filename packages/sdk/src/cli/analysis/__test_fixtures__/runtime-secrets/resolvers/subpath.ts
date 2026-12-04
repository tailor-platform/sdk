import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime/secretmanager";

export default createResolver({
  name: "subpath",
  operation: "query",
  body: async () => ({ value: (await secretmanager.getSecret("payments", "subpath-key")) ?? "" }),
  output: t.object({ value: t.string() }),
});
