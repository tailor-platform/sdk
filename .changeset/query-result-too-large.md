---
"@tailor-platform/sdk": patch
---

`tailor query` and `query()` now say that a result is larger than the 4 MiB one call can return, with the new code `QUERY_RESULT_TOO_LARGE`, instead of blaming the length of the script. `tailor function run`, `runFunctionWatch()`, `executeScript()`, and `tailor seed dump` now say that the result and logs together are too large.
