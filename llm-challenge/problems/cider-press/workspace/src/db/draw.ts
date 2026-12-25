import { db } from "@tailor-platform/sdk";
import { grower } from "./grower";
import { officeOnly, officeOnlyGql } from "./permission";

export const draw = db
  .table("Draw", {
    growerId: db.uuid().relation({ type: "n-1", toward: { table: grower } }),
    bottles: db.int(),
    drawnAt: db.datetime(),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(officeOnlyGql);
