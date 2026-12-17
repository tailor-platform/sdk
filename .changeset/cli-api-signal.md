---
"@tailor-platform/sdk": minor
---

Every function `@tailor-platform/sdk/cli` exports that calls the Platform now takes `signal`, an `AbortSignal`, in its options, and `listWorkspacesOfUser()` in a new third argument. When the signal aborts, the call rejects with its `reason`: a request that only reads stops at once, and a request that changes something is no longer sent. A change already sent finishes, and so does the rest of the call: `truncate()`, for one, runs every remaining truncation once it has sent the first. `apiCall()` stops a request to a method that only reads at once, and sends any other only while the signal has not aborted. The handle that `startWorkflow()`, `resumeWorkflow()`, and `getWorkflowExecution()` return still takes its own `signal` in `wait()`.

`deploy()`, `remove()`, `runFunctionWatch()`, and `withScriptWorkflow()` now stop a request that only reads at once when their signal aborts before they change anything, where they used to let it finish.
