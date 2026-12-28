import { db } from "@tailor-platform/sdk";
import { broker } from "./broker";
import { officeWrites, staffGql } from "./permission";

export const survey = db
  .table("Survey", {
    boat: db.string(),
    brokerId: db.uuid().relation({ type: "n-1", toward: { table: broker } }),
    status: db.enum(["OPEN", "ISSUED"]).default("OPEN"),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(staffGql);
