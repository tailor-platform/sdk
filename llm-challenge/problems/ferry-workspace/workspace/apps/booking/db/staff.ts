import { db } from "@tailor-platform/sdk";
import { writtenBy, writtenByGql } from "./permission";

export const staff = db
  .table("Staff", {
    name: db.string(),
    email: db.string().unique(),
    role: db.enum(["DESK", "YARD", "OFFICE"]),
    ...db.fields.timestamps(),
  })
  .permission(writtenBy("OFFICE"))
  .gqlPermission(writtenByGql("OFFICE"));
