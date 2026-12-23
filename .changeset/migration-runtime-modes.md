---
"@tailor-platform/sdk": patch
---

Internal refactoring: `tailor tailordb migration generate` and `tailor tailordb migration script` hand the runtime modes they record in `diff.json` to the migration file writers as one value. No user-facing behavior change.
