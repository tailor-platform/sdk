# Programmatic API

`packages/sdk/src/cli/lib.ts` is the `@tailor-platform/sdk/cli` entry. It exports two kinds of code:

- **Programmatic API**: functions that do a command's work (`deploy()`, `truncate()`, `listWorkspaces()`, ...) for scripts, servers, tests, and other tools.
- **CLI toolkit**: what CLI plugins build their `tailor` subcommands with (`defineAppCommand`, `arg`, `runMain`, `logger`, `prompt`, the shared argument sets, the error printers). It is CLI adapter code and follows [CLI Logging Guidelines](../.agents/rules/cli-logging.md); this page covers the programmatic API.

## Roles

A command has two parts:

- The **CLI adapter** is the command's `run` handler. It parses flags into options, asks at the terminal, renders output for people or `--json`, and chooses the exit code.
- The **core** is the function the adapter calls and `lib.ts` exports. It takes typed options, does the work, returns the result, and throws a `CLIError`.

The adapter asks before it calls the core. Calling a core function that changes something is the approval. When the question depends on what the core computes, such as a deploy plan that deletes resources, the core takes a callback the adapter supplies to ask it; without the callback, the call is the approval. Until v3, `deploy()` and `migrateGenerate()` throw a `CLIError` that names the callback instead: a v2 call that relied on them asking would otherwise apply what they asked about. The core takes a callback rather than splitting into a plan call and an apply call because one run can ask more than once: `deploy()` asks again after it has applied the static websites that a config's `env` refers to and planned the rebuilt functions, and a split would have to stop in the middle of applying to return that second plan.

## Checklist

Apply it to a programmatic API function you add to `lib.ts`, and to a change in one or in code it calls:

1. **No prompt.** Nothing on the function's path calls `prompt` or reads `canPrompt()`. A decision the CLI asks for at the terminal is an option of the function. When the option is missing and has no safe default, throw a `CLIError` that names it.
2. **No process control.** Nothing on the path calls `process.exit()`, sets `process.exitCode`, reads `process.argv`, or leaves a signal handler installed after the call.
3. **Options name what they control.** Write `schemaCheck: false` or `workspaceId`, not an answer or a flag spelling (`yes`, `noSchemaCheck`, a comma-joined list). Export every option and result type from `lib.ts`.
4. **Results come back.** A function that changes something returns what it changed: the targets, counts, IDs it created or chose, warnings, and actions left to the caller. Nothing the caller needs exists only in log output.
5. **No presentation output.** Tables, success lines, and spinners belong to the adapter. Report progress through an optional `onProgress` callback, and print nothing for it. A warning or an error may still go to stderr as a diagnostic when the result, or the error thrown right after it, carries its facts. The one exception to printing nothing for progress: an error that `onProgress` throws, or a rejection of a promise it returns, is logged as a warning and does not change what the function does or returns.
6. **Errors are coded and fit both callers.** Throw a `CLIError` with a registered `code` and the facts in `context`. A `suggestion` names what to supply, with the option name beside any flag (`workspaceId` / `--workspace-id`). A `next` command is one an API caller can run too, such as `tailor login`; a rerun of a CLI command with other flags belongs to the adapter.
7. **Waiting is cancellable.** A function that polls or waits accepts `signal?: AbortSignal` and stops when it aborts.

A function that is not ready to keep its shape carries the beta mark ([Changeset Conventions](changeset.md#breaking-changes-to-beta-features)).

## Known exceptions

These exports do not meet the checklist yet. Change them only toward it, and remove an entry when its export meets the checklist.

- **Signal handlers left installed:** a spinner started at a terminal, in `waitWorkflowExecution()`, `watchExecutorJob()`, and the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return, adds SIGINT and SIGTERM listeners that stay after the call, so Ctrl+C no longer ends the caller's process.
- **Flag-shaped options:** `DeployOptions` `yes`, `noValidate`, and `noCache`, deprecated in favor of `confirm`, `validate`, and `cache` until v3 removes them, and `configPath` given as a comma-joined string (it also takes an array); the `machineUserSource` option of `query()`.
- **Failures and warnings left out of the result:**
  - `deploy()` prints planning warnings, such as bundled code it cannot find, an IdP service with no permission, or a TailorDB replication destination that is not ready, without returning them. It does the same for the warnings a TailorDB migration's apply raises while it cleans up, rolls back, or keeps tables restricted, for a config whose app id it recorded in `.github/tailor.lock` but could not remove from the config, and for a workspace selection it could save for only some of the configs.
  - Loading a config warns about definitions it accepts with a problem, such as a table permission without `permit`, without returning the warning: `deploy()`, `generate()`, `loadTailorDBNamespaces()`, `loadSeedContext()`, and `runFunctionWatch()` load configs.
  - `migrateGenerate()` reports the changes that can lose data only through the `migrationWritten` and `conversionWritten` events of `onProgress`.
  - `remove()` warns when the config sets no `id` without returning it.
- **Output printed by default:**
  - `deploy()` gives plugins' `onDeployed` hooks the CLI logger as `ctx.logger`, so what a hook logs is printed, and prints the drifted tables with the likely causes and remedies before it throws `MIGRATION_REMOTE_DRIFT`.
  - `waitWorkflowExecution()` and `watchExecutorJob()` print progress unless `showProgress` is false or JSON mode is on.
  - Every export that reads the CLI's config prints that it is waiting while another `tailor` command holds the config file, and that it updated the stored user email when it refreshes a stored login token.
- **Output printed on request:** `deployStaticWebsite()` prints upload progress when its deprecated fifth argument is `true`.
- **Waits without `signal`:** every wait and poll, including the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return, `executeScript()`, `waitForExecution()`, and `query()`.
- **CLI wording in errors:** `query()`'s errors name `--app` and `--namespace`; the change warnings `migrateGenerate()` reports suggest `--rename` without naming the `renames` option; and `WORKSPACE_CREATE_OPTIONS_REQUIRED` and `WORKSPACE_CREATE_FLAG_REQUIRED` from `deploy()` list the workspace creation options by flag in `context.missingOptions` and `context.options`.
