import {
  db,
  unsafeAllowAllGqlPermission,
  unsafeAllowAllTypePermission,
} from "@tailor-platform/sdk";
import { tenant } from "./tenant";

export const user = db
  .table("User", {
    name: db.string(),
    email: db.string().unique(),
    tenantId: db.uuid().relation({ type: "n-1", toward: { table: tenant } }),
  })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
