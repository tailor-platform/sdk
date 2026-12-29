import { db } from "@tailor-platform/sdk";
import { signedIn, signedInGql } from "./permission";
import { person } from "./person";

export const handout = db
  .table("Handout", {
    depot: db.enum(["HARBOUR", "MILL", "STATION"]),
    household: db.string(),
    parcels: db.int(),
    personId: db.uuid().relation({ type: "n-1", toward: { table: person } }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
