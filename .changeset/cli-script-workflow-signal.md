---
"@tailor-platform/sdk": minor
---

`withScriptWorkflow()`, exported from `@tailor-platform/sdk/cli`, takes `signal`, an `AbortSignal`. When it aborts, a read the setup sends before the script is registered stops at once, the rest of the setup stops before its next step, and a run stops waiting for its execution, each rejecting with the signal's `reason`; the call rejects with it too unless the callback catches the run's rejection. The SDK does not cancel an execution the Platform already accepted.

While an execution a run started may still be running, `withScriptWorkflow()` no longer removes its temporary workflow, job function, and function at the end but keeps them with a `temporaryResourcesRemain` warning, so the execution's outcome can still be read. This applies after an abort, after a failure to poll the execution, and after a failed start that may have started one; the last two also affect `tailor seed apply`. The next call refuses with `SCRIPT_WORKFLOW_EXECUTION_ACTIVE` while the execution runs, and removes the resources once it has finished.
