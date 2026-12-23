---
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-architecture": patch
---

`tailor tailordb erd serve` now stops a rebuild that takes more than a minute and reports it as failed, and `tailor architecture serve` and the Architecture and Data flow tabs of `tailor studio` do the same with an analysis that takes more than five minutes, for example when `tailor.config.ts` or a file it imports or lists never finishes loading. Before, such a read kept the two `serve` commands from reading the project again after later edits, and kept the Architecture and Data flow tabs loading, until they were restarted. Now the Studio tabs read the project again the next time they load, and the `serve` commands after the next edit.
