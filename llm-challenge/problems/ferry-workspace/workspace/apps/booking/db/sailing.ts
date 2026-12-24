import { db } from "@tailor-platform/sdk";
import { writtenBy, writtenByGql } from "./permission";

export const sailing = db
  .table("Sailing", {
    code: db.string().unique(),
    route: db.string(),
    boat: db.string(),
    departsAt: db.datetime(),
    seats: db.int(),
    signedOffAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(writtenBy("OFFICE"))
  .gqlPermission(writtenByGql("OFFICE"));
