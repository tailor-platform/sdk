---
"@tailor-platform/sdk": patch
---

The checks for an execution that is still running now ask the Platform for executions whose status is not finished, instead of reading the newest 20 executions or every page. A running execution older than the 20 newest is no longer missed by `withScriptWorkflow()`, `tailor seed apply`, and the migration run that refuse to start while an earlier run is executing, and `tailor workflow prune` no longer reads every execution to find a running one. `tailor sandbox` lists the sandboxes that are not destroyed with a single `NE` condition. This needs a Platform that supports the `NE` filter operator.
