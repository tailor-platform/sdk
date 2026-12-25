import { db } from "@tailor-platform/sdk";
import { writtenBy, writtenByGql } from "./permission";
import { sailing } from "./sailing";

export const booking = db
  .table("Booking", {
    sailingId: db.uuid().relation({ type: "n-1", toward: { table: sailing } }),
    passenger: db.string(),
    seats: db.int(),
    noticeAt: db.datetime({ optional: true }),
    closedAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(writtenBy("DESK", "OFFICE"))
  .gqlPermission(writtenByGql("DESK", "OFFICE"));
