---
"@tailor-platform/sdk": patch
---

`tailor function run --watch`, the `tailor query` REPL, `tailor tailordb migration status`, and `tailor workspace prune` now show the suggestion for a request that failed on authentication, permission, or connection, as the final error of other commands does; for example, a rejected token now suggests checking it with `tailor auth status`. `migration status --json` and `workspace prune --json` include it in their `error` text. `tailor function run --watch` and the content mapper (beta) also suggest `import type` when the code they load imports a type-only export as a value.
