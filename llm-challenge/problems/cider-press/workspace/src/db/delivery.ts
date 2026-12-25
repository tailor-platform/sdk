import { db } from "@tailor-platform/sdk";
import { grower } from "./grower";
import { officeOnly, officeOnlyGql } from "./permission";

export const delivery = db
  .table("Delivery", {
    growerId: db.uuid().relation({ type: "n-1", toward: { table: grower } }),
    ticket: db.string().unique(),
    variety: db.string(),
    kilos: db.int(),
    brix: db.decimal({ scale: 1 }),
    grade: db.enum(["DESSERT", "CIDER", "JUICE"]),
    deliveredAt: db.datetime(),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(officeOnlyGql);
