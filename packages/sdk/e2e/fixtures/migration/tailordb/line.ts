import {
  db,
  unsafeAllowAllGqlPermission,
  unsafeAllowAllTypePermission,
} from "@tailor-platform/sdk";

export const line = db
  .table("Line", {
    qty: db.int(),
    ratio: db.float(),
    price: db.decimal({ scale: 2 }),
    rate: db.decimal({ scale: 10 }),
    discounts: db.decimal({ scale: 2, array: true, optional: true }),
    grp: db.string(),
    body: db.string().vector(),
  })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);

export type line = typeof line;
