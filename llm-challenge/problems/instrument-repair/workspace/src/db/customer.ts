import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";

export const customer = db
  .table("Customer", {
    name: db.string(),
    email: db.string().unique(),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
