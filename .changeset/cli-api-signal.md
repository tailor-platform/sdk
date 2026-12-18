---
"@tailor-platform/sdk": minor
---

The functions `@tailor-platform/sdk/cli` exports that call the Platform without taking `signal` now take it, an `AbortSignal`, in their options, and `listWorkspacesOfUser()` in a new third argument. When the signal aborts, such a call rejects with its `reason`: a request that only reads stops at once, and a request that changes something is no longer sent. A change already sent finishes, and so does the rest of the call, which then returns its result: `truncate()`, for one, runs every remaining truncation once it has sent the first. `apiCall()` stops a request to a method that only reads at once, and sends any other only while the signal has not aborted. The handle that `startWorkflow()`, `resumeWorkflow()`, and `getWorkflowExecution()` return still takes its own `signal` in `wait()`.
