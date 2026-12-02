---
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-studio": patch
---

Internal refactoring: the `tailor seed`, `tailor setup`, `tailor tailordb erd`, and `tailor studio` plugins print a failure through one shared error printer. No user-facing behavior change.
