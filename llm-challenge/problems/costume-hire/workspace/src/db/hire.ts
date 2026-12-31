import { db } from "@tailor-platform/sdk";
import { branch } from "./branch";
import { costume } from "./costume";
import { branchWrites, staffGql } from "./permission";

export const hire = db
  .table("Hire", {
    costumeId: db.uuid().relation({ type: "n-1", toward: { table: costume } }),
    branchId: db.uuid().relation({ type: "n-1", toward: { table: branch } }),
    customer: db.string(),
    fromDate: db.date(),
    toDate: db.date(),
    status: db.enum(["BOOKED", "OUT", "BACK"]).default("BOOKED"),
    ...db.fields.timestamps(),
  })
  .permission(branchWrites)
  .gqlPermission(staffGql);
