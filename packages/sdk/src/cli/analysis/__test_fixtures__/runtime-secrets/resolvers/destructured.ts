import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime";

const { getSecret } = secretmanager;

export default createResolver({
  name: "destructured",
  operation: "query",
  body: async () => ({ value: (await getSecret("payments", "destructured-key")) ?? "" }),
  output: t.object({ value: t.string() }),
});
