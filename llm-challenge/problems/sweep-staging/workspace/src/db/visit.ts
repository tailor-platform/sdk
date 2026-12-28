import { db } from "@tailor-platform/sdk";
import { customer } from "./customer";
import { signedIn, signedInGql } from "./permission";

export const visit = db
  .table("Visit", {
    customerId: db.uuid().relation({ type: "n-1", toward: { table: customer } }),
    startsAt: db.datetime(),
    chimneys: db.int(),
    fee: db.decimal({ scale: 2 }),
    status: db.enum(["BOOKED", "DONE", "CANCELLED"]).default("BOOKED"),
    report: db.string({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
