---
"@tailor-platform/sdk": patch
---

When `tailor deploy`, or the `deploy()` / `apply()` exports of `@tailor-platform/sdk/cli`, stop with `MIGRATION_SCHEMA_CHECK_FAILED`, they now suggest only `tailor tailordb migration generate`. They no longer suggest `--no-schema-check`, which applies the local table definitions outside the migration history and is meant for recovery.
