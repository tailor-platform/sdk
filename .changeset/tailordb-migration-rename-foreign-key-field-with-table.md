---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `tailor tailordb migration generate` and `migrateGenerate()` now recognize a renamed foreign key field when the table it points at is renamed in the same change, such as `User` to `Person` together with `Order.userId` to `Order.personId`. `--rename User:Person --rename "Order.userId:personId"` failed with `MIGRATION_RENAME_INVALID`, and with `--rename User:Person` alone the command wrote the field as removed and added without asking, so its values were not copied. The field rename is now accepted next to the table rename. A run that cannot prompt and names only the table rename now fails with `MIGRATION_RENAME_UNRESOLVED` instead of writing a migration: pass `--rename "Order.userId:personId"` (`renames`) too, or `--drop "Order.userId"` (`drops`) to confirm the removal.
