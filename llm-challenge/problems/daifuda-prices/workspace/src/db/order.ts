import { db } from "@tailor-platform/sdk";
import { article } from "./article";
import { signedIn, signedInGql } from "./permission";

export const order = db
  .table("Order", {
    number: db.string().unique(),
    shop: db.string(),
    articleId: db.uuid().relation({ type: "n-1", toward: { table: article } }),
    quantity: db.int(),
    price: db.decimal({ scale: 2 }),
    orderedAt: db.datetime(),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
