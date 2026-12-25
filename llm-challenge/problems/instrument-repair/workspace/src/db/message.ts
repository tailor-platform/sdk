import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";
import { repair } from "./repair";

export const message = db
  .table("Message", {
    repairId: db.uuid().relation({ type: "n-1", toward: { table: repair } }),
    kind: db.enum(["QUOTE", "PARTS_ORDERED", "READY"]),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
