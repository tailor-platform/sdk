---
"@tailor-platform/sdk": patch
---

`tailor deploy` now recovers when its process stops partway through several TailorDB migrations and one of them changes a table's GraphQL permission. Each migration now writes the GraphQL permission its own version of the schema gives a table. Before, the first pending migration already wrote the permission of the last one, so a deploy stopped before reaching the last migration left a permission that no checkpoint describes, and the next `tailor deploy` failed with `MIGRATION_REMOTE_DRIFT`. While a migration's script runs, a table now has the permission of that migration rather than that of the final config.
