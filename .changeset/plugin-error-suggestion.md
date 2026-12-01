---
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-studio": patch
---

`tailor seed`, `tailor setup`, `tailor tailordb erd`, and `tailor studio` now show the suggestion for an authentication, permission, or connection failure, or for a type-only export imported as a value, as other `tailor` commands do. It is printed under the error and included in the GitHub Actions annotation; `tailor setup update` lists it under the target that failed. For example, a rejected token now suggests checking it with `tailor auth status`, and a lost connection warns that a write may already have completed.
