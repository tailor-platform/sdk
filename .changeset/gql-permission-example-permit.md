---
"@tailor-platform/sdk": patch
---

Fix the Permissions example in the TailorDB docs: its `.gqlPermission()` policies omitted `permit: true`, so they denied the GraphQL access they were meant to allow. If you copied it, add `permit: true` to those policies. The section now also says that a policy without `permit` denies, even where another policy allows.
