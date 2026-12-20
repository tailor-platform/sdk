---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `tailor tailordb migration generate` and `migrateGenerate()` now recognize a renamed table whose foreign key points at another table renamed in the same change. Two such tables could not be recorded as renames: `--rename Customer:Client --rename Order:Purchase` failed with `MIGRATION_RENAME_INVALID`, and with `--rename Customer:Client` alone the command wrote `Order` as removed and `Purchase` as added without asking, so `Order`'s records were not copied. Both renames are now accepted, and the generated script copies the referenced table first. A run that cannot prompt and names only the referenced table's rename now fails with `MIGRATION_RENAME_UNRESOLVED` instead of writing a migration: pass `--rename` (`renames`) for the other table too, or `--drop` (`drops`) to confirm its removal.
