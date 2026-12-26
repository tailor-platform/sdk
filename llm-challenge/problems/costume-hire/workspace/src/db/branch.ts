import { db } from "@tailor-platform/sdk";
import { officeWrites, staffGql } from "./permission";

export const branch = db
  .table("Branch", {
    name: db.string(),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(staffGql);
