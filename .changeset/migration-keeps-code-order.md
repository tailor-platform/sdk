---
"@tailor-platform/sdk": patch
---

Keep the order your code gives fields, enum values, and index fields when `tailor deploy` applies TailorDB migrations. The deploy wrote every table of the namespace in the order the migrations recorded, which puts an added or renamed field last and leaves a later reordering out. After such a deploy, `tailor deploy --dry-run` listed tables as updates although your code had not changed since, for example when a migration had added a field with a default above `...db.fields.timestamps()`. An index whose fields you had reordered also went back to its old field order until the next deploy. `tailor tailordb migration sync`, `tailor tailordb migration resolve`, and `tailor tailordb migration test` now keep the order of your code too.
