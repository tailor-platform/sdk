import { db } from "@tailor-platform/sdk";
import { officeOnly, officeOnlyGql } from "./permission";

export const grower = db
  .table("Grower", {
    name: db.string(),
    email: db.string().unique(),
    role: db.enum(["OFFICE", "GROWER"]),
    pressCredit: db.int(),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(officeOnlyGql);
