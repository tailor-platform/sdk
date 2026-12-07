import { db } from "@tailor-platform/sdk";
import { lesson } from "./lesson";
import { member } from "./member";
import { signedIn, signedInGql } from "./permission";
import { studio } from "./studio";

export const booking = db
  .table("Booking", {
    studioId: db.uuid().relation({ type: "n-1", toward: { table: studio } }),
    lessonId: db.uuid().relation({ type: "n-1", toward: { table: lesson } }),
    memberId: db.uuid().relation({ type: "n-1", toward: { table: member } }),
    status: db.enum(["ACTIVE", "CANCELLED"]).default("ACTIVE"),
    paymentStatus: db.enum(["UNPAID", "PAID", "REFUNDED"]).default("UNPAID"),
    cancelledAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
