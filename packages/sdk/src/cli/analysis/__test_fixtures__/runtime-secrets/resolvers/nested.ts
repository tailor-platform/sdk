import { createResolver, t } from "@tailor-platform/sdk";
import * as runtime from "@tailor-platform/sdk/runtime";

const {
  secretmanager: { getSecret: read },
} = runtime;

export default createResolver({
  name: "nested",
  operation: "query",
  body: async () => ({ value: (await read("payments", "nested-key")) ?? "" }),
  output: t.object({ value: t.string() }),
});
