import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";

export const person = db
  .table("Person", {
    name: db.string(),
    email: db.string(),
    role: db.enum(["OFFICE", "COORDINATOR", "VOLUNTEER"]),
    depot: db.enum(["HARBOUR", "MILL", "STATION"], { optional: true }),
    active: db.bool(),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
