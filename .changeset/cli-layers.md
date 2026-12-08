---
"@tailor-platform/sdk": patch
---

Internal refactoring: the CLI's shared modules are grouped into directories by role, and lower CLI layers no longer import higher ones. No user-facing behavior change.
