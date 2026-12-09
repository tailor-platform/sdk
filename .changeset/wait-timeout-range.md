---
"@tailor-platform/sdk": patch
---

`tailor function run --async` and `tailor workflow run` accept a `--timeout` longer than about 24 days instead of refusing it with `WORKFLOW_RUN_TIMEOUT_TOO_LONG`, which is no longer reported.
