import { db } from "@tailor-platform/sdk";
import { readOnlyGql, staffWritePermission } from "./permission";

export const member = db
  .table("Member", {
    name: db.string(),
    email: db.string().unique(),
    role: db.enum(["STAFF", "MEMBER"]),
    ...db.fields.timestamps(),
  })
  .permission(staffWritePermission)
  .gqlPermission(readOnlyGql);
