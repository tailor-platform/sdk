---
"@tailor-platform/sdk": patch
---

Internal refactoring: `tailor workflow run`, `tailor seed apply`, and the TailorDB migrations that `tailor deploy` and `tailor tailordb migration test` run now wait through the polling loop `tailor workflow wait` uses. The commands' output, errors, and polling times do not change.
