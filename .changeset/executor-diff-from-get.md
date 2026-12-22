---
"@tailor-platform/sdk": patch
---

`tailor-sdk deploy` now fetches the full definition of each existing executor it plans to keep and compares the local executor against that instead of the executor list. The list no longer carries target configurations, so every executor was planned as an update on every deploy.
