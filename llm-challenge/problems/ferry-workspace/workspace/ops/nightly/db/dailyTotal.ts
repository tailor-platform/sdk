import { db } from "@tailor-platform/sdk";
import { writtenBy, writtenByGql } from "../../../apps/booking/db/permission";

export const dailyTotal = db
  .table("DailyTotal", {
    day: db.date().unique(),
    seats: db.int(),
    ...db.fields.timestamps(),
  })
  .permission(writtenBy("OFFICE"))
  .gqlPermission(writtenByGql("OFFICE"));
