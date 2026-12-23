---
"@tailor-platform/sdk": patch
---

Report the documented error code instead of `RPC_NOT_FOUND` when the Platform does not find what a command reads or waits for:

- `WORKFLOW_EXECUTION_NOT_FOUND`: `tailor workflow wait` and `tailor workflow executions <execution-id>`
- `EXECUTOR_JOB_NOT_FOUND`: `tailor executor jobs <executor> <job-id> --wait`
- `EXECUTOR_NOT_FOUND`: `tailor executor jobs <executor> <job-id> --wait` and `tailor executor trigger`
- `FUNCTION_EXECUTION_NOT_FOUND`: `tailor function logs <execution-id>`, with or without `--follow`
- `MACHINE_USER_NOT_FOUND`: `tailor machineuser token` and `tailor query`
- `WORKSPACE_NOT_FOUND`, `ORGANIZATION_NOT_FOUND`, and `FOLDER_NOT_FOUND`: `tailor workspace get`, `tailor organization get`, and `tailor organization folder get`

A command that waits for an execution or a job it started, such as `tailor workflow start --wait` or `tailor function run`, does the same when that one goes missing. The Platform's own message moves to `error.details`, and `error.context` holds the IDs or names looked up instead of `method` and `identifiers`. The functions of `@tailor-platform/sdk/cli` that do the same, such as `waitWorkflowExecution()`, `watchExecutorJob()`, `getWorkspace()`, and `executeScript()`, reject with a `CLIError` that has the Platform's error as its `cause`.
