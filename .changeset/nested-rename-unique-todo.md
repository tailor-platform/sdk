---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration generate` and `tailor tailordb migration script` now add a `TODO` to resolve duplicate values when a confirmed rename of a nested member also makes it unique (for example `--rename "User.address.zip:zipCode"` where `zipCode` adds `.unique()`). Before, the script only copied the values, and deploying it over duplicate values failed in the post-migration phase. Replace the `TODO`, or remove it when the copied values are already unique. `migration generate`, and `compareSnapshots` from `@tailor-platform/sdk/cli` given the rename, also list `Unique constraint added to field` among the breaking changes. In each step, the copy of renamed members now comes before the nested member `TODO`s. A `migrate.ts` generated earlier has no such `TODO`: resolve the duplicates in the same step, after the copy, before you deploy it.
