---
"@tailor-platform/sdk": patch
---

Internal refactoring: `tailor generate`, `tailor deploy`, and the `tailor tailordb migration` commands that load tables share one implementation of loading tables and plugin-generated executors. No user-facing behavior change.
