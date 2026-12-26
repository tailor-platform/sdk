import { db } from "@tailor-platform/sdk";
import { branch } from "./branch";
import { branchEdits, staffGql } from "./permission";

export const costume = db
  .table("Costume", {
    code: db.string().unique(),
    title: db.string(),
    branchId: db.uuid().relation({ type: "n-1", toward: { table: branch } }),
    dayRate: db.decimal({ scale: 2 }),
    condition: db.enum(["READY", "CLEANING", "REPAIR"]).default("READY"),
    note: db.string({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(branchEdits)
  .gqlPermission(staffGql);
