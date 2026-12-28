import { db } from "@tailor-platform/sdk";
import { officeWrites, staffGql } from "./permission";

export const broker = db
  .table("Broker", {
    name: db.string(),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(staffGql);
