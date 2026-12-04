---
"@tailor-platform/sdk": patch
---

When `tailor deploy` stops with `MIGRATION_SCHEMA_CHECK_FAILED`, it now suggests only `tailor tailordb migration generate`. It no longer suggests `--no-schema-check`, which applies the local table definitions outside the migration history and is meant for recovery.
