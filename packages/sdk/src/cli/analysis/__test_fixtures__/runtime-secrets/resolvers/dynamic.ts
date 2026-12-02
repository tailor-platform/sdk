import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime";

const { getSecret } = secretmanager;

export default createResolver({
  name: "dynamic",
  operation: "query",
  body: async (context) => ({ value: (await getSecret("payments", context.input.name)) ?? "" }),
  input: { name: t.string() },
  output: t.object({ value: t.string() }),
});
