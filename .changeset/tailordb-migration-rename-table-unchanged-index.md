---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `tailor tailordb migration generate` and `migrateGenerate()` now recognize a renamed table whose index lists the same fields in another order than the migration history, or sets `unique: false` where the history leaves `unique` out. Neither is a schema change, but both kept the table from being a rename candidate: the command wrote the table as removed and added without asking, so its records were not copied, and `--rename Old:New` failed with `MIGRATION_RENAME_INVALID`. The rename is now offered and accepted. A run that cannot prompt now fails with `MIGRATION_RENAME_UNRESOLVED` for such a table until `--rename` or `--drop` (`renames` or `drops`) names it.
