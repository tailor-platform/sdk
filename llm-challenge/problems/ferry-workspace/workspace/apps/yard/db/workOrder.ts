import { db } from "@tailor-platform/sdk";
import { writtenBy, writtenByGql } from "../../booking/db/permission";

export const workOrder = db
  .table("WorkOrder", {
    boat: db.string(),
    task: db.string(),
    neededBy: db.datetime(),
    repeatDays: db.int({ optional: true }),
    noticeAt: db.datetime({ optional: true }),
    doneAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(writtenBy("YARD", "OFFICE"))
  .gqlPermission(writtenByGql("YARD", "OFFICE"));
