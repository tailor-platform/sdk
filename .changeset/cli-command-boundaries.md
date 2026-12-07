---
"@tailor-platform/sdk": patch
---

Internal refactoring: CLI commands no longer import each other's modules; the code several commands share lives outside the command directories. No user-facing behavior change.
