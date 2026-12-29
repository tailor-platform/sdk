---
"@tailor-platform/sdk": patch
---

`tailor generate`, `tailor deploy` (also with `--dry-run` or `TAILOR_DEPLOY_BUILD_ONLY=true`), `tailor architecture`, the Architecture and Data flow tabs of `tailor studio`, and `tailor tailordb migration test` now stop with `RESOLVER_NAME_CONFLICT` when a query or mutation resolver has the name of an operation of the same kind generated in the same application: one of a table, such as the mutation `deleteItem` beside the table `Item`, or the query `me` of an Auth service with a `userProfile`. The error names the resolver and the table with their files, and the plugin that generated either. Before, nothing reported the conflict until `deploy` failed with `failed to compose SDL` after it had applied part of the changes. When the types of the two operations happened to match, `deploy` succeeded and only one of the two answered; such a config stops now too. Rename the resolver, or turn the table's operation off with `gqlOperations`.
