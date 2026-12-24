---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration sync` and `tailor tailordb migration resolve` now stop with `TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES`, without moving the checkpoint, when the schema they apply brings back a required field and existing records have no value for it. Before, they succeeded and left records that GraphQL queries and SQL updates failed on. Fill in the records, for example with `tailor query --engine sql`, and run the command again. In a workspace where an earlier version left such records, first run `tailor tailordb migration sync` with a migration that does not have the field. A required member inside a `db.object()` field is still not checked. When `resolve --rollback` stops this way, its suggestion now names the migration that requires the field.
