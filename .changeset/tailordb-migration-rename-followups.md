---
"@tailor-platform/sdk": patch
---

Recompute TailorDB migration rename prompts after each table decision so declining a table rename also skips dependent renames. Make a generated field rename depend on the target table copy when its foreign key is retargeted.
