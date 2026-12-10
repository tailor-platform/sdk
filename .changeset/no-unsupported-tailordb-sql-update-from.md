---
"@tailor-platform/eslint-plugin-sdk": patch
---

`no-unsupported-tailordb-sql` now reports `UPDATE ... FROM`, which TailorDB rejects: `.from()` on an `updateTable()` query, and `UPDATE ... FROM` in raw SQL. An existing setup may report more.
