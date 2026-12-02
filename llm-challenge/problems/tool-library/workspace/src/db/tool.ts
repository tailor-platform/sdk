import { db } from "@tailor-platform/sdk";
import { readOnlyGql, staffWritePermission } from "./permission";

export const tool = db
  .table("Tool", {
    name: db.string(),
    status: db.enum(["AVAILABLE", "ON_LOAN", "RETIRED"]).default("AVAILABLE"),
    lateFeePerDay: db.decimal({ scale: 2 }),
    ...db.fields.timestamps(),
  })
  .permission(staffWritePermission)
  .gqlPermission(readOnlyGql);
