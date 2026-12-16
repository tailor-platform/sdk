---
"@tailor-platform/sdk-codemod": minor
---

Add `v3/cli-wait-show-progress`, which reports each `showProgress` passed to `waitWorkflowExecution()`, `watchExecutorJob()`, or the `wait()` method of a `startWorkflow()` or `resumeWorkflow()` handle, an option removed in v3, for review.
