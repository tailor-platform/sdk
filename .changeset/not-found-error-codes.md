---
"@tailor-platform/sdk": patch
---

Report the documented error code instead of `RPC_NOT_FOUND` when the Platform does not find what a command reads or waits for:

- `WORKFLOW_EXECUTION_NOT_FOUND`: `tailor workflow wait` and `tailor workflow executions <execution-id>`
- `EXECUTOR_JOB_NOT_FOUND`: `tailor executor jobs <executor> <job-id> --wait` and `tailor executor trigger --wait`
- `EXECUTOR_NOT_FOUND`: `tailor executor jobs <executor> <job-id> --wait` and `tailor executor trigger`
- `FUNCTION_EXECUTION_NOT_FOUND`: `tailor function logs <execution-id>`, with or without `--follow`
- `MACHINE_USER_NOT_FOUND`: `tailor machineuser token` and `tailor query`
- `WORKSPACE_NOT_FOUND`, `ORGANIZATION_NOT_FOUND`, and `FOLDER_NOT_FOUND`: `tailor workspace get`, `tailor organization get`, and `tailor organization folder get`

`tailor workflow start --wait`, `tailor workflow resume --wait`, `tailor function run` without `--async`, `tailor query`, `tailor seed apply`, `tailor seed dump`, and `tailor tailordb migration test` do the same when the execution they wait for goes missing, and the `downstreamExecutionNotTracked` warning of `tailor executor trigger --wait` and `tailor executor jobs --wait` carries the documented code. The Platform's own message moves to `error.details`, and `error.context` holds the IDs or names looked up instead of `method` and `identifiers`. The functions of `@tailor-platform/sdk/cli` that do the same, such as `waitWorkflowExecution()`, `watchExecutorJob()`, `getWorkspace()`, and `executeScript()`, reject with a `CLIError` that has the Platform's error as its `cause`.
