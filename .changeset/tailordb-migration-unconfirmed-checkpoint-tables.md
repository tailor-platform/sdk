---
"@tailor-platform/sdk": patch
---

Name the tables that stay in maintenance mode when `tailor deploy` cannot confirm a TailorDB migration's checkpoint update. A table the migration created kept the GraphQL create, update, and delete operations disabled and published no record events, but the `migrationCheckpointUnconfirmed` warning did not say so. The warning now lists these tables, also as `context.restrictedTables`. A table that a first deployment created from its `0000` checkpoint and the migration changed now stays in maintenance mode too, so the next deploy runs the migration again instead of stopping with `MIGRATION_REMOTE_DRIFT`.
