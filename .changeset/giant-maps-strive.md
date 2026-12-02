---
"@tailor-platform/sdk": patch
---

`tailor function run --watch`, the `tailor query` REPL, and `tailor tailordb migration status` now show the suggestion that a failed request to the Platform carries, such as checking a rejected token with `tailor auth status`, as the final error of other commands does. `tailor workspace prune` shows it for a workspace it fails to delete or keeps because its expiry cannot be read. `tailor deploy` shows it for each failure when applying resources and saving their metadata both fail. `tailor tailordb migration status --json` and the failed deletions of `tailor workspace prune --json` include it in their `error` text. `tailor function run --watch` and the content mapper (beta) also suggest `import type` when the code they load imports a type-only export as a value.
