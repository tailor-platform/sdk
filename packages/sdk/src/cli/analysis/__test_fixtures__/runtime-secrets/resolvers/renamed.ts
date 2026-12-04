import { createResolver, t } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime";

const { getSecrets: readAll } = secretmanager;

export default createResolver({
  name: "renamed",
  operation: "query",
  body: async () => {
    const values = await readAll("mail", ["host", "token"]);
    return { value: values.host ?? "" };
  },
  output: t.object({ value: t.string() }),
});
