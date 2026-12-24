---
"@tailor-platform/sdk": minor
---

**Beta:** `@tailor-platform/sdk/cli` now exports `runWorkflowJob()`, which runs a workflow job with the jobs it starts as a temporary workflow without deploying, like `tailor workflow run`. It returns the result with the logs of every job, reports progress through `onProgress`, and stops waiting when `signal` aborts. The `--json` output of `tailor workflow run` now lists the warnings of the run in `warnings`.
