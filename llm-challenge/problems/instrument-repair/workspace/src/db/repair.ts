import { db } from "@tailor-platform/sdk";
import { customer } from "./customer";
import { signedIn, signedInGql } from "./permission";

export const repair = db
  .table("Repair", {
    customerId: db.uuid().relation({ type: "n-1", toward: { table: customer } }),
    instrument: db.string(),
    partCode: db.string(),
    quantity: db.int(),
    status: db.enum(["NEW", "QUOTED", "DECLINED", "PARTS_ORDERED", "DONE"]).default("NEW"),
    quote: db.decimal({ scale: 2, optional: true }),
    answerBy: db.datetime({ optional: true }),
    note: db.string({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
