import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";

export const article = db
  .table("Article", {
    code: db.string().unique(),
    name: db.string(),
    price: db.decimal({ scale: 2 }),
    priceSince: db.date(),
    note: db.string({ optional: true }),
    shelf: db.string({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
