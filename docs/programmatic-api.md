# Programmatic API

`packages/sdk/src/cli/lib.ts` is the `@tailor-platform/sdk/cli` entry. It exports two kinds of code:

- **Programmatic API**: functions that do a command's work (`deploy()`, `truncate()`, `listWorkspaces()`, ...) for scripts, servers, tests, and other tools.
- **CLI toolkit**: what CLI plugins build their `tailor` subcommands with (`defineAppCommand`, `arg`, `runMain`, `logger`, `prompt`, the shared argument sets, the error printers). It is CLI adapter code and follows [CLI Logging Guidelines](../.agents/rules/cli-logging.md); this page covers the programmatic API.

## Roles

A command has two parts:

- The **CLI adapter** is the command's `run` handler. It parses flags into options, asks at the terminal, renders output for people or `--json`, and chooses the exit code.
- The **core** is the function the adapter calls and `lib.ts` exports. It takes typed options, does the work, returns the result, and throws a `CLIError`.

The adapter asks before it calls the core. Calling a core function that changes something is the approval. When the question depends on what the core computes, such as a deploy plan, the core takes a callback the adapter supplies to ask it; without the callback, the call is the approval.

## Checklist

Apply it to a programmatic API function you add to `lib.ts`, and to a change in one or in code it calls:

1. **No prompt.** Nothing on the function's path calls `prompt` or reads `canPrompt()`. A decision the CLI asks for at the terminal is an option of the function. When the option is missing and has no safe default, throw a `CLIError` that names it.
2. **No process control.** Nothing on the path calls `process.exit()`, sets `process.exitCode`, reads `process.argv`, or leaves a signal handler installed after the call.
3. **Options name what they control.** Write `schemaCheck: false` or `workspaceId`, not an answer or a flag spelling (`yes`, `noSchemaCheck`, a comma-joined list). Export every option and result type from `lib.ts`.
4. **Results come back.** A function that changes something returns what it changed: the targets, counts, IDs it created or chose, warnings, and actions left to the caller. Nothing the caller needs exists only in log output.
5. **No presentation output.** Tables, success lines, and spinners belong to the adapter. Report progress through an optional `onProgress` callback, and print nothing for it.
6. **Errors are coded and fit both callers.** Throw a `CLIError` with a registered `code` and the facts in `context`. A `suggestion` names what to supply, with the option name beside any flag (`workspaceId` / `--workspace-id`). A `next` command is one an API caller can run too, such as `tailor login`; a rerun of a CLI command with other flags belongs to the adapter.
7. **Waiting is cancellable.** A function that polls or waits accepts `signal?: AbortSignal` and stops when it aborts.

A function that is not ready to keep its shape carries the beta mark ([Changeset Conventions](changeset.md#breaking-changes-to-beta-features)).

## Known exceptions

These exports do not meet the checklist yet. Change them only toward it, and remove an entry when its export meets the checklist.

- **Prompts, and `process.exit(130)` when one is aborted:** `deploy()` (plan confirmations unless `yes`, workspace selection and creation, the app ID question for a moved config), `planAppIds()`, and `migrateGenerate()` (unless `yes`; it also opens `$EDITOR` in a terminal).
- **`process.argv` read:** `runFunctionWatch()` reads `--machine-user` from `process.argv` to tell where the machine user came from, and `deploy()` and `remove()` read it through `recoveryContextArgs()` to build recovery commands such as `tailor login`.
- **Signal handlers left installed:** a spinner started at a terminal, in `deploy()`'s migrations, `waitWorkflowExecution()`, `watchExecutorJob()`, and the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return, adds SIGINT and SIGTERM listeners that stay after the call, so Ctrl+C no longer ends the caller's process.
- **Flag-shaped options:** `DeployOptions` `yes`, `noSchemaCheck`, `noValidate`, `noCache`, `cleanCache`, and `configPath` as a comma-joined list; `MigrateGenerateOptions.yes`; the `machineUserSource` option of `query()`.
- **Option and result types not exported:** the options and result of `query()`, the options of `generateUserTypes()`, `generateWorkspaceUserTypes()`, `loadWorkspaceId()`, and `loadAccessToken()`, the options of `loadConfig()` and `compareSnapshots()`, and the results of `createWorkspace()`, `getWorkspace()`, `organizationTree()`, and `ensureConfigId()`.
- **Errors logged instead of thrown:** `generateUserTypes()` and `generateWorkspaceUserTypes()` log a failure and return.
- **Mutations that return nothing:** `generate()`, `generateUserTypes()`, and `generateWorkspaceUserTypes()`.
- **Results without their targets:** `remove()` returns no list of the resources it removed.
- **Warnings only in the output:** an applied `deploy()` returns the changes it applied but not its plan's `warnings` (secrets without a value, unmanaged resources it took over, missing dependent applications) or `notes`, which only its printed plan lists.
- **Output printed by default:** `deploy()` prints the deployment plan, the applied result, the dry-run line, a line for each of `yes`, `noValidate`, and `cleanCache`, and a spinner while migrations run, `remove()` the removed resources, and `truncate()` a line per table; `migrateGenerate()`, `generate()`, `generateUserTypes()`, `planAppIds()`, `ensureConfigId()`, and `rotateIdPClientSecret()` print what they did; `waitWorkflowExecution()`, `watchExecutorJob()`, and `deployStaticWebsite()` print progress unless `showProgress` is false (or, for the two waits, in JSON mode).
- **Waits without `signal`:** every wait and poll, including the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return, `executeScript()`, `waitForExecution()`, and `query()`.
- **CLI wording in errors:** workspace and config errors suggest `--workspace-id` or `--config`, and `deploy()`'s workspace errors give a `tailor deploy` rerun as `next`; outside a terminal, `deploy()` and `migrateGenerate()` without `yes` suggest `--yes`; `createWorkspace()` suggests `--organization-id`; `query()`'s errors name `--app` and `--namespace`; `truncate()`'s option errors name only `--all` and `--namespace`; and `runFunctionWatch()`'s `MACHINE_USER_REQUIRED` names only `--machine-user`, and its `SCRIPT_SCHEMA_DRIFT` suggests `--allow-schema-drift`, which it has no option for.
- **One entry for both kinds:** the CLI toolkit is exported from `lib.ts` beside the programmatic API.
