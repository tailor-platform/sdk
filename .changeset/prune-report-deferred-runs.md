---
"@tailor-platform/sdk": patch
---

`tailor workflow prune` now reports the runs it leaves because they show no execution and were created less than a minute ago, and says when to run it again. Such a run may be one another command is about to start, or a finished run whose workflow an earlier removal already deleted while one of its job functions or functions remains: there, running `tailor workflow prune` right after the warning about the failed removal printed `Removed 0 finished run(s).` and nothing else. With `--json`, these runs are listed under `deferred` with the time after which they can be removed unless they have started (`retryAt`).
