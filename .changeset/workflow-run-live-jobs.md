---
"@tailor-platform/sdk": minor
---

`runWorkflowJobAsTemporaryWorkflow()` now reports more about a run that is still going. With `onProgress`, the `running` event gives the `logs` and `result` of the jobs that have finished, the `logs` of suspended jobs, and the `arg` passed to the job or wait that a job is waiting for. The returned `jobExecutions` carry the `arg` values seen while the run was going.
