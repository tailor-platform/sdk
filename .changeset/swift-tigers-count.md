---
"@tailor-platform/sdk": patch
---

Keep a table's `.replication()` when a plugin adds fields to the table. Before, the table was left out of every replication. `tailor deploy` and the programmatic `apply()` now add the table to the replications its `.replication()` names, and `tailor tailordb migration test` does the same in the workspace it deploys to. They also check those entries against the table with the plugin's fields, as for other tables, so an entry that names a replication the namespace does not declare or a field the table does not have, or two entries that set the same replication, now fail with `CONFIG_INVALID`. Plugins, `getExtendedTable()`, and `loadTailorDBNamespaces()` now see the table's `.replication()` entries too.
