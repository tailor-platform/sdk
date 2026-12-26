import { db } from "@tailor-platform/sdk";
import { officeGql, officeWrites } from "./permission";
import { person } from "./person";
import { purchase } from "./purchase";

export const message = db
  .table("Message", {
    personId: db.uuid().relation({ type: "n-1", toward: { table: person } }),
    purchaseId: db.uuid().relation({ type: "n-1", toward: { table: purchase } }),
    kind: db.enum(["TO_DECIDE", "DECIDED"]),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(officeGql);
