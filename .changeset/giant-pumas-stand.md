---
"@tailor-platform/sdk": patch
---

Fix jobs of a workflow failing with a `ReferenceError` after `tailor deploy` or in `tailor workflow run` when another top-level statement of the workflow file reads a job: a workflow held in a variable (`const flow = createWorkflow({ ... }); export default flow;`), one created by a helper function (`export default defineFlow(mainJob)`), or a list such as `[jobA, jobB].map((job) => job.name)`. Two jobs declared in one `export const` statement no longer stop `tailor deploy`, `tailor workflow run`, `tailor architecture export`, or `tailor tailordb migration test` with `MISSING_EXPORT`, and `tailor workflow run --job` can run an exported job of a file that writes its main job inside `createWorkflow({ mainJob: createWorkflowJob({ ... }) })`.

A job that no workflow starts now stops the build of the other jobs in its file when the statement that declares it uses a Node.js global such as `process`, or loads a Node.js built-in module with `import()` or `require()`, outside the job's `body`: in its `publishEvents`, in another variable of the same `export const`, or in another property of an object that holds the job. The same goes for a function that the statement calls, such as a spread helper (`...jobDefaults()`) or one around `createWorkflowJob()`. The error names the file and, for a global, one of those other jobs instead of the unused one.
