---
"@tailor-platform/sdk": patch
---

When `tailor tailordb migration sync` stops because records have no value for a required field, its suggestion now names `tailor query --engine sql` for filling them in. It named a migration script applied by `tailor deploy`, which stops with `MIGRATION_REMOTE_DRIFT` after such a `sync`.
