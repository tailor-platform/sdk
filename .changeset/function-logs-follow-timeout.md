---
"@tailor-platform/sdk": patch
---

`tailor function logs --follow --timeout` now reports the timeout (`FUNCTION_EXECUTION_TIMEOUT`) when a poll is still waiting at the deadline, instead of sometimes failing with a `canceled` error.
