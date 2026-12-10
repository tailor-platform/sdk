---
"@tailor-platform/sdk": patch
---

Internal refactor: the decision of what a failed Pre-migration phase or script leaves behind (keep the Pre-migration schema, or roll back and whether to clear the migration record) now runs through a `@toiroakr/chisel` state machine. Deploy behavior is unchanged.
