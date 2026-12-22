---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `tailor tailordb migration generate` and `migrateGenerate()` no longer treat a removed and an added nested field (`db.object(...)`) as a rename when a decimal member of the field changes its `scale`. The pair was offered as a rename and `--rename "Table.old:new"` was accepted, and the generated script copied the values with no warning, although the same scale change on a field that keeps its name is rejected. `--rename` for such a pair now fails with `MIGRATION_RENAME_INVALID`, and the pair is no longer reported as a rename candidate. A run that cannot prompt and gives neither a rename nor a drop now generates a removal and addition for this pair. Rename the field in one migration and change the member's scale in later ones, as the TailorDB migration docs describe for a nested member.
