---
"@tailor-platform/sdk": patch
---

Internal refactoring: `tailor tailordb migration generate` decides once whether a field becomes required, becomes unique, or narrows its decimal scale, for field changes and renames alike. No user-facing behavior change.
