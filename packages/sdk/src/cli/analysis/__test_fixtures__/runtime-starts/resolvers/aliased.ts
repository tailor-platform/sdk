import { createResolver, t } from "@tailor-platform/sdk";
import { workflow as wf } from "@tailor-platform/sdk/runtime";

export default createResolver({
  name: "aliased",
  operation: "mutation",
  body: () => {
    // oxlint-disable-next-line typescript/no-deprecated -- the deprecated public API is what is analyzed here
    wf.execJobFunction("send-receipt", { orderId: "1" });
    return { ok: true };
  },
  output: t.object({ ok: t.bool() }),
});
