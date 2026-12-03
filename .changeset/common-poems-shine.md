---
"@tailor-platform/sdk": patch
---

Fix `bundleMigrationScript()` (Beta) failing on a migration script that exports `steps`. Its bundle runs the steps in dependency order, each in its own transaction, in one execution. A script it cannot bundle because it exports neither `main` nor `steps` in a form the SDK can read, such as steps that form a cycle, now fails with that reason instead of `MISSING_EXPORT`.
