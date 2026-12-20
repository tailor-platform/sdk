---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` leaving a workflow on the previous version of a job after a deploy that failed half-way. When a deploy registered a job whose code changed and then failed or was interrupted before it updated every workflow that runs the job, later deploys reported those workflows as unchanged while they kept running the job's previous code. Deploy now updates a workflow that does not run the latest version of each of its jobs, including a workflow whose own definition did not change.
