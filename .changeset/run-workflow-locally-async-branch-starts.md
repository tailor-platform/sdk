---
"@tailor-platform/sdk": patch
---

Fix `runWorkflowLocally()` for a job body that awaits before calling `.start()` in concurrent branches it awaits together, such as `await Promise.all(ids.map(async (id) => { await load(id); return processItem.start({ id }); }))`. Such a run failed with `Workflow job start sequence changed while replaying` although the body was deterministic, ran a started job's body twice, or ran a job as if another started job had started it. A branch still awaiting when its run ended could also start its job inside the next `runWorkflowLocally()` call and fail that run. Each `.start()` now belongs to the job body that called it. A `.start()` that a queue or limiter created outside the job body runs on behalf of an earlier pass now fails the run with an error that says so.
