import { db } from "@tailor-platform/sdk";
import { lido } from "./lido";
import { officeGql, officeWrites } from "./permission";
import { person } from "./person";

export const approvalRule = db
  .table("ApprovalRule", {
    lidoId: db.uuid().relation({ type: "n-1", toward: { table: lido } }),
    step: db.int(),
    fromAmount: db.int(),
    approverId: db.uuid().relation({ type: "n-1", toward: { table: person } }),
    ...db.fields.timestamps(),
  })
  .permission(officeWrites)
  .gqlPermission(officeGql);
