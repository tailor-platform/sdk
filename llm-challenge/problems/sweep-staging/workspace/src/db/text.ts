import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";
import { visit } from "./visit";

export const text = db
  .table("Text", {
    visitId: db.uuid().relation({ type: "n-1", toward: { table: visit } }),
    kind: db.enum(["CONFIRMATION", "REMINDER"]),
    to: db.string(),
    body: db.string(),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
