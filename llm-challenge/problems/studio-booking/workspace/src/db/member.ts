import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";
import { studio } from "./studio";

export const member = db
  .table("Member", {
    name: db.string(),
    email: db.string().unique(),
    role: db.enum(["ADMIN", "MANAGER", "MEMBER"]),
    studioId: db.uuid().relation({ type: "n-1", toward: { table: studio } }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
