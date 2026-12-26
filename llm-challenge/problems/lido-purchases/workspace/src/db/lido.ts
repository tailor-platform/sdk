import { db } from "@tailor-platform/sdk";
import { officeGql, officeWrites } from "./permission";

export const lido = db
  .table("Lido", { name: db.string(), ...db.fields.timestamps() })
  .permission(officeWrites)
  .gqlPermission(officeGql);
