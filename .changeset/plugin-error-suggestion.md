---
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-studio": patch
---

`tailor seed`, `tailor setup`, `tailor tailordb erd`, and `tailor studio` now print a failure's suggestion and include it in the GitHub Actions annotation, as other `tailor` commands do. For example, a rejected token now suggests checking it with `tailor auth status`, and a lost connection warns that a write may already have completed.
