---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy`, `tailor deploy --dry-run`, and the programmatic `apply()` planning an update when a table's permission conditions, or a GraphQL permission's policies or conditions, differ from your definitions only in order. A deploy that applies a migration changing a table's permissions stores the table's conditions in sorted order, and `tailor tailordb migration sync` and `tailor tailordb migration resolve` store GraphQL permissions in sorted order too, so the next deploy reported an update even though nothing had changed. `tailor deploy --no-schema-check` also no longer re-applies such a table after the pending migrations.
