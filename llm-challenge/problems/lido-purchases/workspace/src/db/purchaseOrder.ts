import { db } from "@tailor-platform/sdk";
import { officeGql, officeWrites } from "./permission";
import { purchase } from "./purchase";

export const purchaseOrder = db
  .table("PurchaseOrder", {
    number: db.int().unique(),
    purchaseId: db.uuid().relation({ type: "n-1", toward: { table: purchase } }),
    amount: db.int(),
    deliveredAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(officeGql);
