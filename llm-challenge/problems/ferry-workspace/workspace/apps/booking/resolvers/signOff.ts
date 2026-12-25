import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";
import { isCrew } from "../isCrew";

export default createResolver({
  name: "signOff",
  description: "Signs a sailing off once the boat has left",
  operation: "mutation",
  permission: isCrew,
  invoker: "batch",
  input: { sailingCode: t.string() },
  output: t.object({ sailingId: t.uuid() }),
  body: async ({ input }) => {
    const { id } = await getDB("fleet")
      .updateTable("Sailing")
      .set({ signedOffAt: new Date() })
      .where("code", "=", input.sailingCode)
      .where("signedOffAt", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
    return { sailingId: id };
  },
});
