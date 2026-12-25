import { db } from "@tailor-platform/sdk";
import { staffGql, staffWrites } from "./permission";
import { survey } from "./survey";

export const finding = db
  .table("Finding", {
    surveyId: db.uuid().relation({ type: "n-1", toward: { table: survey } }),
    place: db.string(),
    remark: db.string(),
    grade: db.enum(["A", "B", "C"]),
    ...db.fields.timestamps(),
  })
  .permission(staffWrites)
  .gqlPermission(staffGql);
