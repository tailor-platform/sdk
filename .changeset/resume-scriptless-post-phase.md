---
"@tailor-platform/sdk": patch
---

`tailor deploy` no longer stops with `MIGRATION_REMOTE_DRIFT` when an earlier deploy was interrupted while it finished a migration without a script, such as one that only removes a field: after it changed some or all of the tables, before it recorded the migration as applied. The next deploy now runs that migration again and finishes it.

It also no longer stops with that error when a deploy was interrupted right after it created a table that a later pending migration removes. The next deploy left the table without the GraphQL permission its migration defines, so a second interruption made every later deploy stop.
