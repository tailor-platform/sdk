---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration test` now tells you how to recover when a source namespace's checkpoint is past the latest local migration (`MIGRATION_TEST_SOURCE_AHEAD`). The error's suggestion says to pull the latest migration files if the checkout is behind, and otherwise to run `migration status` to compare the source workspace's checkpoint with the local history. The error code and message are unchanged.
