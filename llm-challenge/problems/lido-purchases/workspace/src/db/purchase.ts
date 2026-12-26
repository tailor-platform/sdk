import { db } from "@tailor-platform/sdk";
import { lido } from "./lido";
import { officeGql, officeWrites } from "./permission";
import { person } from "./person";

export const purchase = db
  .table("Purchase", {
    lidoId: db.uuid().relation({ type: "n-1", toward: { table: lido } }),
    requestedById: db.uuid().relation({ type: "n-1", toward: { table: person } }),
    item: db.string(),
    amount: db.int(),
    status: db.enum(["WAITING", "APPROVED", "REJECTED"]).default("WAITING"),
    comment: db.string({ optional: true }),
    executionId: db.string({ optional: true }).description("The run of purchase-approval"),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(officeGql);
