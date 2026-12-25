import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";

export const customer = db
  .table("Customer", {
    number: db.string().unique().serial({ start: 1, format: "SW-%05d" }),
    name: db.string(),
    phone: db.string(),
    email: db.string().unique(),
    address: db.string(),
    note: db.string({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
