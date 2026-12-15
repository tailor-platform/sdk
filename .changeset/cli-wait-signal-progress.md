---
"@tailor-platform/sdk": minor
---

**Breaking change**: `waitWorkflowExecution()` and `watchExecutorJob()`, exported from `@tailor-platform/sdk/cli`, no longer print progress by default. Pass `onProgress` to receive the progress as events, typed `WorkflowWaitProgressEvent` and `ExecutorJobWatchProgressEvent`, and print what you need; the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return takes `onProgress` too. The `showProgress` option of these three is deprecated: until v3 removes it, `showProgress: true` still prints the progress to stderr.

The waits and polls of `@tailor-platform/sdk/cli` can be stopped: `waitWorkflowExecution()`, `watchExecutorJob()`, the `wait()` method of the `startWorkflow()` and `resumeWorkflow()` handles, the `wait()` method `getWorkflowExecution()` returns, `executeScript()`, `waitForExecution()`, and `query()` take `signal`, an `AbortSignal`. When it aborts, the call rejects with the signal's `reason`; the execution it waited for keeps running. `waitForExecution()` takes the poll interval and the signal as `{ pollInterval, signal }`, and still takes a number, and the `wait()` method `getWorkflowExecution()` returns also takes `onProgress`.

`getWorkflowExecution()` and `watchExecutorJob()` no longer print the problems they hit, such as job logs that could not be fetched or a downstream execution that could not be tracked, and return them as `warnings`; `watchExecutorJob()` still prints them too when the deprecated `showProgress` is true. `tailor executor jobs <job-id> --wait --json`, `tailor executor trigger --wait --json`, `tailor workflow start --wait --logs --json`, `tailor workflow resume --wait --logs --json`, `tailor workflow wait --logs --json`, and `tailor workflow executions <execution-id> --logs --json`, also with `--wait`, print them in `warnings` too. An error that `onProgress` throws, or a rejection of a promise it returns, is printed as a warning, once per call, and the wait goes on with its result unchanged.

The `machineUserSource` option of `query()` is deprecated: leave it out. `query()`'s errors about the app, the namespace, and the machine user name the option and the flag together, such as `` `namespace` / `--namespace` ``, and so does `tailor query`. So does the suggestion of `TAILORDB_TABLE_NAMESPACE_AMBIGUOUS`, which `truncate()`, `tailor tailordb truncate`, and `tailor seed apply` also raise.

A spinner the CLI shows during a call to `@tailor-platform/sdk/cli`, such as during `deploy()`'s migrations, no longer keeps Ctrl+C from ending the caller's process. During the call, Ctrl+C clears the spinner and ends the process unless the caller listens for SIGINT itself; after the call, the spinner leaves no SIGINT or SIGTERM listener behind.

What to check when upgrading:

- A script that relied on these waits printing progress to stderr without passing `showProgress` prints nothing: pass `onProgress`.
- Code that reads the warnings `getWorkflowExecution()` and `watchExecutorJob()` printed, such as from stderr, reads `warnings` instead.
- A script that relied on Ctrl+C being ignored while a spinner ran, such as during `deploy()`'s migrations, now stops there.
