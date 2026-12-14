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
4. **Results come back.** A function that changes something returns what it changed: the targets, counts, IDs it created or chose, warnings, and actions left to the caller. Nothing the caller needs exists only in log output.
5. **No presentation output.** Tables, success lines, and spinners belong to the adapter. Report progress through an optional `onProgress` callback, and print nothing for it. A warning or an error may still go to stderr as a diagnostic when the result, or the error thrown right after it, carries its facts. The one exception to printing nothing for progress: an error that `onProgress` throws, or a rejection of a promise it returns, is logged as a warning and does not change what the function does or returns.
6. **Errors are coded and fit both callers.** Throw a `CLIError` with a registered `code` and the facts in `context`. A `suggestion` names what to supply, with the option name beside any flag (`workspaceId` / `--workspace-id`). A `next` command is one an API caller can run too, such as `tailor login`; a rerun of a CLI command with other flags belongs to the adapter.
7. **Waiting is cancellable.** A function that polls or waits accepts `signal?: AbortSignal` and stops when it aborts.

A function that is not ready to keep its shape carries the beta mark ([Changeset Conventions](changeset.md#breaking-changes-to-beta-features)).

## Known exceptions

These exports do not meet the checklist yet. Change them only toward it, and remove an entry when its export meets the checklist.

- **Signal handlers left installed:** a spinner started at a terminal, in `waitWorkflowExecution()`, `watchExecutorJob()`, and the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return, adds SIGINT and SIGTERM listeners that stay after the call, so Ctrl+C no longer ends the caller's process.
- **`process.argv` read:** when a create that `deploy()` planned returns an unexpected `AlreadyExists`, it reads `process.argv` into a crash report and prints where it saved the report.
- **Flag-shaped options:** `DeployOptions` `yes`, `noValidate`, and `noCache`, deprecated in favor of `confirm`, `validate`, and `cache` until v3 removes them, and `configPath` given as a comma-joined string (it also takes an array); the `machineUserSource` option of `query()`.
- **Decisions without an option:** `deploy()` has no option for whether an app directory moved, which `tailor deploy` asks when `.github/tailor.lock` has no entry for a config and one entry whose config no longer exists. It throws `APP_ID_NOT_RECORDED`, whose suggestion names the `confirmMove` option of `planAppIds()`; `planAppIds()` without `confirmMove` throws it too.
- **Failures and warnings left out of the result:**
  - `deploy()` prints planning warnings, such as bundled code it cannot find or an IdP service with no permission, without returning them. It does the same for the warnings a TailorDB migration's apply raises while it cleans up, rolls back, or keeps tables restricted, for a TailorDB replication destination that is not ready after it creates or updates it, for a config whose app id it recorded in `.github/tailor.lock` but could not remove from the config, and for a workspace selection it could not save when it was given `workspaceId` or deploys one config.
  - Loading a config warns about definitions it accepts with a problem without returning the warning: every export that loads a config, `loadConfigFile()` included, warns about an `env` value that looks like a credential, and `deploy()`, `generate()`, `migrateGenerate()`, `analyzeApplication()`, `loadTailorDBNamespaces()`, `loadSeedContext()`, and `runFunctionWatch()` also warn about a table permission without `permit`.
  - `migrateGenerate()` reports the changes that can lose data only through the `migrationWritten` and `conversionWritten` events of `onProgress`.
  - `runFunctionWatch()` prints the errors its file watcher raises, and warns when it ignores the argument for a resolver with no input schema or runs a workflow job without the jobs it starts, without reporting them through `onEvent`.
  - `remove()` warns when the config resolves to no app id, and with `.github/tailor.lock` also when the config's `id` is missing from the lock or repeats its entry, without returning the warning.
- **Output printed by default:**
  - `deploy()` gives plugins' `onDeployed` hooks the CLI logger as `ctx.logger`, so what a hook logs is printed, and streams the output of a command a hook runs through `ctx.exec` to stderr unless the hook sets `output`. It prints the drifted tables with the likely causes and remedies before it throws `MIGRATION_REMOTE_DRIFT`, the schema changes missing from migration files before `MIGRATION_SCHEMA_CHECK_FAILED`, and the unknown checkpoints, with the recovery steps that the error's suggestion calls "above", before `MIGRATION_CHECKPOINT_UNKNOWN`.
  - `waitWorkflowExecution()` and `watchExecutorJob()` print progress unless JSON mode is on; `showProgress` overrides that default either way.
  - An export that refreshes a stored login token, and `createProfile()`, print that they are waiting while another `tailor` command holds the CLI's config file; the refresh also prints that it updated the stored user email.
- **Output printed on request:** `deployStaticWebsite()` prints upload progress when its deprecated fifth argument is `true`.
- **Waits without `signal`:** every wait and poll, including the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return, `executeScript()`, `waitForExecution()`, and `query()`.
- **CLI wording in errors:** `query()`'s errors name `--app` and `--namespace`, and its `MACHINE_USER_REQUIRED`, like that of `startWorkflow()`, says to specify `--machine-user`; `deploy()`'s `EVENT_SUBSCRIPTION_OWNER_NOT_FOUND` says to add a config to `--config`, and `truncate()`'s `TAILORDB_TABLE_NAMESPACE_AMBIGUOUS` says to pass `--namespace`; the warnings for a removed nested-field member that `migrateGenerate()` reports suggest `--rename` without naming the `renames` option; and `WORKSPACE_CREATE_OPTIONS_REQUIRED` and `WORKSPACE_CREATE_FLAG_REQUIRED` from `deploy()` list the workspace creation options by flag in `context.missingOptions` and `context.options`.
