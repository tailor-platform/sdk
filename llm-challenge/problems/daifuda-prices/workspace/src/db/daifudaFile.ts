import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";

export const daifudaFile = db
  .table("DaifudaFile", {
    name: db.string(),
    content: db.string().description("The file's bytes as Base64"),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
