---
"@tailor-platform/sdk": patch
---

Internal refactoring: CLI helpers for finding `tailor.config.ts`, reading Auth settings during deploy, and resolving static website URL placeholders now live with the code that uses them instead of in the Platform client modules. No user-facing behavior change.
