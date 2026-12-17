---
"@tailor-platform/sdk": patch
---

Internal refactoring: `runFunctionWatch()` keeps whether a run is idle, running, queued, or closing as one state instead of three booleans. No user-facing behavior change.
