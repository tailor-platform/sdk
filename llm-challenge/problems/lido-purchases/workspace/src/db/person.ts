import { db } from "@tailor-platform/sdk";
import { officeGql, officeWrites } from "./permission";

export const person = db
  .table("Person", {
    name: db.string(),
    director: db.bool().default(false),
    away: db.bool().default(false),
    deputyId: db.uuid({ optional: true }).relation({
      type: "n-1",
      toward: { type: "self", as: "deputy" },
      backward: "deputyFor",
    }),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(officeGql);
