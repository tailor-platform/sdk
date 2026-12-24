import { db } from "@tailor-platform/sdk";
import { grower } from "./grower";
import { officeOnly, officeOnlyGql } from "./permission";

export const creditEntry = db
  .table("CreditEntry", {
    growerId: db.uuid().relation({ type: "n-1", toward: { table: grower } }),
    source: db.enum(["DELIVERY", "VOUCHER"]),
    reference: db.string(),
    millilitres: db.int(),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(officeOnlyGql);
