import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";
import { studio } from "./studio";

export const instructor = db
  .table("Instructor", {
    studioId: db.uuid().relation({ type: "n-1", toward: { table: studio } }),
    name: db.string(),
    hourlyRate: db.decimal({ scale: 2 }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
