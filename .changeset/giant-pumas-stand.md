---
"@tailor-platform/sdk": patch
---

Fix jobs of a workflow failing with a `ReferenceError` after `tailor deploy` or in `tailor workflow run` when another top-level statement of the workflow file reads a job: a workflow held in a variable (`const flow = createWorkflow({ ... }); export default flow;`), one created by a helper function (`export default defineFlow(mainJob)`), or a list such as `[jobA, jobB].map((job) => job.name)`. Two jobs declared in one `export const` statement no longer stop `tailor deploy`, `tailor workflow run`, `tailor architecture export`, or `tailor tailordb migration test` with `MISSING_EXPORT`, and `tailor workflow run --job` can run an exported job of a file that writes its main job inside `createWorkflow({ mainJob: createWorkflowJob({ ... }) })`.

A job that no workflow starts now stops the build of the other jobs in its file when its `publishEvents`, or a function called around `createWorkflowJob()`, uses a Node.js global such as `process` or a Node.js built-in module. The error names the file and, for a global, one of those other jobs instead of the unused one.
