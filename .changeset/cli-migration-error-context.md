---
"@tailor-platform/sdk": minor
---

`MIGRATION_SCHEMA_CHECK_FAILED` lists each namespace with the changes no migration file records in `error.context.namespaces`, and `MIGRATION_REMOTE_DRIFT` each namespace with its drifted tables. The suggestion of `MIGRATION_CHECKPOINT_UNKNOWN` states the recovery steps for a namespace that fell behind before `tailor tailordb migration rebaseline` ran.
