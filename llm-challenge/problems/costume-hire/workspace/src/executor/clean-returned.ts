import { createExecutor, recordUpdatedTrigger } from "@tailor-platform/sdk";
import { hire } from "../db/hire";
import { getDB } from "../generated/db";

export default createExecutor({
  name: "clean-returned",
  description: "Sends a costume to the cleaner when its hire comes back",
  trigger: recordUpdatedTrigger({
    type: hire,
    condition: ({ newRecord, oldRecord }) =>
      newRecord.status === "BACK" && oldRecord.status !== "BACK",
  }),
  operation: {
    kind: "function",
    invoker: "batch",
    body: async ({ newRecord }) => {
      await getDB("wardrobe")
        .updateTable("Costume")
        .set({ condition: "CLEANING" })
        .where("id", "=", newRecord.costumeId)
        .execute();
    },
  },
});
