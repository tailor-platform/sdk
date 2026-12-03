import { db } from "@tailor-platform/sdk";
import { member } from "./member";
import { memberPermission, readOnlyGql } from "./permission";
import { tool } from "./tool";

export const loan = db
  .table("Loan", {
    memberId: db.uuid().relation({ type: "n-1", toward: { table: member } }),
    toolId: db.uuid().relation({ type: "n-1", toward: { table: tool } }),
    dueOn: db.date(),
    returnedAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(memberPermission)
  .gqlPermission(readOnlyGql);
