import { db } from "@tailor-platform/sdk";
import { instructor } from "./instructor";
import { signedIn, signedInGql } from "./permission";
import { studio } from "./studio";

export const lesson = db
  .table("Lesson", {
    studioId: db.uuid().relation({ type: "n-1", toward: { table: studio } }),
    instructorId: db.uuid().relation({ type: "n-1", toward: { table: instructor } }),
    code: db.string().unique(),
    title: db.string(),
    startsAt: db.datetime(),
    capacity: db.int(),
    price: db.decimal({ scale: 2 }),
    ...db.fields.timestamps(),
  })
  .permission(signedIn)
  .gqlPermission(signedInGql);
