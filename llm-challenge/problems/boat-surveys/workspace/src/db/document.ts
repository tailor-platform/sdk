import { db } from "@tailor-platform/sdk";
import { staffGql, staffWrites } from "./permission";
import { survey } from "./survey";

export const document = db
  .table("Document", {
    surveyId: db.uuid().relation({ type: "n-1", toward: { table: survey } }),
    kind: db.enum(["PHOTO", "PLAN", "WORKING", "REPORT"]),
    name: db.string(),
    contentType: db.string(),
    content: db.string({ optional: true }).description("Base64"),
    ...db.fields.timestamps(),
  })
  .permission(staffWrites)
  .gqlPermission(staffGql);
