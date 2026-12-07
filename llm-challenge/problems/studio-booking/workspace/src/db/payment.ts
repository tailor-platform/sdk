import { db } from "@tailor-platform/sdk";
import { booking } from "./booking";
import { signedIn, signedInGql } from "./permission";
import { studio } from "./studio";

export const payment = db
  .table("Payment", {
    studioId: db.uuid().relation({ type: "n-1", toward: { table: studio } }),
    bookingId: db.uuid().relation({ type: "n-1", toward: { table: booking } }),
    kind: db.enum(["CHARGE", "REFUND"]),
    amount: db.decimal({ scale: 2 }),
    receivedAt: db.datetime(),
    reference: db.string(),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
