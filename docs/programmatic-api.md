# Programmatic API

`packages/sdk/src/cli/lib.ts` is the `@tailor-platform/sdk/cli` entry. It exports two kinds of code:

- **Programmatic API**: functions that do a command's work (`deploy()`, `truncate()`, `listWorkspaces()`, ...) for scripts, servers, tests, and other tools.
- **CLI toolkit**: what CLI plugins build their `tailor` subcommands with (`defineAppCommand`, `arg`, `runMain`, `logger`, `prompt`, the shared argument sets, the error printers). It is CLI adapter code and follows [CLI Logging Guidelines](../.agents/rules/cli-logging.md); this page covers the programmatic API.

## Roles

A command has two parts:

- The **CLI adapter** is the command's `run` handler. It parses flags into options, asks at the terminal, renders output for people or `--json`, and chooses the exit code.
- The **core** is the function the adapter calls and `lib.ts` exports. It takes typed options, does the work, returns the result, and throws a `CLIError`.

The adapter asks before it calls the core. Calling a core function that changes something is the approval. When the question depends on what the core computes, such as a deploy plan that deletes resources, the core takes a callback the adapter supplies to ask it; without the callback, the call is the approval. `deploy()` and `migrateGenerate()` throw a `CLIError` that names the callback instead: a call written when they asked at the terminal would otherwise apply what they asked about. The core takes a callback rather than splitting into a plan call and an apply call because one run can ask more than once: `deploy()` asks again after it has applied the static websites that a config's `env` refers to and planned the rebuilt functions, and a split would have to stop in the middle of applying to return that second plan.

## Checklist

Apply it to a programmatic API function you add to `lib.ts`, and to a change in one or in code it calls:

1. **No prompt.** Nothing on the function's path calls `prompt` or reads `canPrompt()`. A decision the CLI asks for at the terminal is an option of the function. When the option is missing and has no safe default, throw a `CLIError` that names it.
2. **No process control.** Nothing on the path calls `process.exit()`, sets `process.exitCode`, reads `process.argv`, or leaves a signal handler installed after the call.
3. **Options name what they control.** Write `schemaCheck: false` or `workspaceId`, not an answer or a flag spelling (`yes`, `noSchemaCheck`, a comma-joined list). Export every option and result type from `lib.ts`.
4. **Results come back.** A function that changes something returns what it changed: the targets, counts, IDs it created or chose, warnings, and actions left to the caller. Nothing the caller needs exists only in log output. A warning goes through `reportWarning()` (`cli/errors/warnings.ts`), which prints it and records it, or through `recordWarning()`, which only records it, when the function returns it for its command to print: a function that changes something collects what it recorded with `withCollectedWarnings()`, or with `collectWarnings()` when it merges them into its result itself as `deploy()` does, and returns them as `warnings`, and its command prints that same result for `--json`. A caller of any other export gets the warnings through `collectWarnings()`, which `lib.ts` exports.
5. **No presentation output.** Tables, success lines, and spinners belong to the adapter. Report progress through an optional `onProgress?: (event: <Name>ProgressEvent) => void` callback whose event is a union discriminated by `type`, export each event type from `lib.ts`, and print nothing for it. A warning or an error may still go to stderr as a diagnostic when the result, or the error thrown right after it, carries its facts. The one exception to printing nothing for progress: an error that `onProgress` throws, or a rejection of a promise it returns, is logged as a warning and does not change what the function does or returns. Call the caller's listener through `guardProgressListener()` (`cli/ui/progress-listener.ts`), bound to a local in the function that calls it or one enclosing it: `local/guard-progress-listener` reports a call of anything named `onProgress` or `onEvent` that is not such a local, so give an internal callback another name. It leaves to review a listener passed on under another name, or called through `.call` / `.apply`, a computed key, or a wrapper such as `as`.
6. **Errors are coded and fit both callers.** Throw a `CLIError` with a registered `code` and the facts in `context`. A `suggestion` names what to supply, with the option name beside any flag (`workspaceId` / `--workspace-id`). A `next` command is one an API caller can run too, such as `tailor login`; a rerun of a CLI command with other flags belongs to the adapter.
7. **Waiting is cancellable.** A function that polls or waits accepts `signal?: AbortSignal`, stops when it aborts, and rejects with the signal's `reason`.

A function that is not ready to keep its shape carries the beta mark ([Changeset Conventions](changeset.md#breaking-changes-to-beta-features)).

## Known exceptions

These exports do not meet the checklist yet. Change them only toward it, and remove an entry when its export meets the checklist.

- **Flag-shaped options:** `DeployOptions` `yes`, `noValidate`, and `noCache`, deprecated in favor of `confirm`, `validate`, and `cache`, and `configPath` given as a comma-joined string, deprecated in favor of an array, until v3 removes them; and `query()`'s deprecated `machineUserSource`.
- **Warnings left out of a failure:** `deploy()` returns the `onAppLabelsDropped` and `workspaceSdkVersionNotRecorded` warnings, which carry their facts as fields rather than a `message`, only in the result of a deploy that succeeds; when a later step fails, such as an `onDeployed` hook, they are only printed.
- **Output printed by default:** `deploy()` gives plugins' `onDeployed` hooks the CLI logger as `ctx.logger`, so what a hook logs is printed, and streams the output of a command a hook runs through `ctx.exec` to stderr unless the hook sets `output`.
- **Output printed on request:** `waitWorkflowExecution()`, `watchExecutorJob()`, and the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return print progress when the deprecated `showProgress` is true, and `watchExecutorJob()` then also prints its warnings; `deployStaticWebsite()` prints upload progress when its deprecated fifth argument is `true`.
- **Waits without `signal`:** `deploy()` and `remove()` stop at their next step, so a request in flight, the requests of the step that applies the plan, and a running `onDeployed` hook finish before they reject, apart from a wait for another deploy's secrets state file lock or for a TailorDB migration run, which stops at once, the checks before each pending migration and before the start or resume of its run, and the static website uploads of a hook's `publish()`, which stop at once and make `publish()` reject, so the deploy stops when the hook lets that rejection through; an export that takes no `signal`, when it refreshes a stored login token before its requests, for its wait for the CLI's config file while another `tailor` command holds it (an export that takes `signal` stops that wait, and stops waiting for the refresh request, which goes on and stores the token); `runFunctionWatch()`'s setup, such as reading the config and its requests, which an abort lets end before the call rejects; and `withScriptWorkflow()`'s setup requests and the request that starts each run, which an abort lets end, and its removal of the resources an earlier run left, and of its own resources, which an abort waits for before the call rejects.
