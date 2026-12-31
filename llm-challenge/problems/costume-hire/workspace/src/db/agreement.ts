import { db } from "@tailor-platform/sdk";
import { officeOnly, staffGql } from "./permission";

export const agreement = db
  .table("Agreement", {
    customer: db.string().unique(),
    discount: db.int().description("Percent off the day rate"),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(staffGql);
