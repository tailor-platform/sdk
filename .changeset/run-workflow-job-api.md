---
"@tailor-platform/sdk": minor
---

`@tailor-platform/sdk/cli` now exports `runWorkflowJobAsTemporaryWorkflow()`, which runs a workflow job with the jobs it starts as a temporary workflow without deploying, like `tailor workflow run`. It returns the result with the logs and result of each job, reports progress through `onProgress`, and stops waiting when `signal` aborts. The `--json` output of `tailor workflow run` now includes `workspaceId`, `jobName`, and `jobExecutions`, and lists the warnings of the run in `warnings`, and a job whose logs could not be read is reported as a warning.
