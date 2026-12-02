---
"@tailor-platform/sdk": patch
---

Fix `bundleMigrationScript()` (Beta) failing on a migration script that exports `steps`. Its bundle runs the steps in dependency order, each in its own transaction, in one execution.
