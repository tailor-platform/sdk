---
"@tailor-platform/sdk": patch
---

Internal refactoring: `tailor workflow start`, `tailor workflow resume`, `tailor workflow wait`, `tailor workflow executions`, `tailor executor jobs`, and `tailor executor trigger` wait through one shared polling loop, and `tailor function logs --follow` polls through the loop `tailor function run --async` uses. No user-facing behavior change.
