---
description: "Inspect function registries, view function execution logs, and run one-off functions on the Tailor Platform without deploying."
---

# Function Commands

Commands for managing function registries and viewing function execution logs.

## function

Manage functions

**Usage**

```
tailor function [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                   | Aliases    | Description                                                     |
| ----------------------------------------- | ---------- | --------------------------------------------------------------- |
| [`function get`](#function-get)           | -          | Get a function registry by name                                 |
| [`function list`](#function-list)         | -          | List function registries in a workspace                         |
| [`function logs`](#function-logs)         | -          | List or get function execution logs.                            |
| [`function run`](#function-run)           | `test-run` | Run a function on the Tailor Platform server without deploying. |
| [`function scaffold`](#function-scaffold) | `script`   | Scaffold a one-off script to run with `function run`.           |

### function get

Get a function registry by name

**Usage**

```
tailor function get [options]
```

**Options**

| Option                          | Alias | Description       | Required | Default | Env                            |
| ------------------------------- | ----- | ----------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID      | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--name <NAME>`                 | `-n`  | Function name     | Yes      | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### function list

List function registries in a workspace

**Usage**

```
tailor function list [options]
```

**Options**

| Option                          | Alias | Description                                              | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                             | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                        | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                 | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited) | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### function logs

List or get function execution logs.

**Usage**

```
tailor function logs [options] [execution-id]
```

**Arguments**

| Argument       | Description                                         | Required |
| -------------- | --------------------------------------------------- | -------- |
| `execution-id` | Execution ID (if provided, shows details with logs) | No       |

**Options**

| Option                          | Alias | Description                                                                                  | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                 | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                            | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                                                     | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0: unlimited)                                             | No       | `50`     | -                              |
| `--severity <SEVERITY>`         | -     | Only log entries at this level or higher (debug, info, warning, error; detail mode only)     | No       | -        | -                              |
| `--follow`                      | `-f`  | Keep polling a running execution and print new log entries as they arrive (detail mode only) | No       | `false`  | -                              |
| `--interval <INTERVAL>`         | `-i`  | Polling interval for --follow (e.g., '3s', '500ms', '1m')                                    | No       | `"3s"`   | -                              |
| `--timeout <TIMEOUT>`           | `-t`  | Maximum time to keep following (e.g., '30s', '10m'); unbounded by default                    | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**List all function execution logs**

```bash
$ tailor function logs
```

**Get execution details with logs**

```bash
$ tailor function logs <execution-id>
```

**Output as JSON**

```bash
$ tailor function logs --json
```

**Get execution details as JSON**

```bash
$ tailor function logs <execution-id> --json
```

**Stream log entries of a running execution until it completes**

```bash
$ tailor function logs <execution-id> --follow
```

**Show only warnings and errors**

```bash
$ tailor function logs <execution-id> --severity warning
```

**Notes**

Each execution includes `errorKind`, which tells you where a failure came from: `USER_RUNTIME` (your code threw while running, or exceeded its time, memory, or CPU limit), `USER_NON_RUNTIME` (your script failed while loading, before your function was called, such as when its top-level code threw), `PLATFORM` (a failure on the Platform side, or the Platform aborting the run because of its own deadline or cancellation), `NONE` (no error), or `UNSPECIFIED` (not recorded, or a kind this CLI version does not recognize). A workflow job waiting on another job also reports `USER_NON_RUNTIME` when that job fails or is canceled. `errorName` and `errorMessage` hold the error's name and message, or `null` when none was recorded. The list table omits `errorMessage`; use `--json` or the execution details to read it.

Each execution also includes `hasPlatformLogs`, which is `true` when the Platform added log lines of its own to the execution. The flag is best-effort: `false` does not guarantee there are none, so read the `logEntries` of the execution details to be sure. The list table shows a `hasPlatformLogs` column, marking flagged executions with `yes`, only when at least one listed execution is flagged.

Execution details include `logEntries`, the structured log lines (message, severity, timestamp, source) recorded while the function ran. They are available while the execution is still running. `source` is `USER` for your function's own output, `PLATFORM` for a line the Platform added, or `UNSPECIFIED` (not recorded, or a source this CLI version does not recognize); the human-readable output marks Platform lines with `[PLATFORM]`. The `logs` string joins their messages with newlines.

Use `--follow` to keep polling a running execution and print new log entries as they arrive until it completes. Polling continues while the execution is suspended at a wait point, and indefinitely unless `--timeout` is set. With `--json`, `--follow` waits for completion and then emits the final execution details once.

Use `--severity` to show only the log entries at that level or higher when viewing a specific execution. `console.log` lines (severity `LOG`) rank with `debug`, so `--severity info` hides them. An entry with no recorded severity matches no level. A severity newer than this CLI version knows is compared by its rank and shown as `UNSPECIFIED`. The level applies to `logEntries` and `logs` with `--json` too.

When viewing a specific execution that failed, the command displays error details with the stack trace mapped back to your original source files (clickable file links and code snippets, matching `function run` output).

Stack traces are mapped only when the execution includes a content hash for the exact build that ran. If the content hash is missing or the build is no longer available, the command falls back to a plain-text error display.

### function run

Run a function on the Tailor Platform server without deploying.

**Aliases:** `test-run`

**Usage**

```
tailor function run [options] <file>
```

**Arguments**

| Argument | Description               | Required |
| -------- | ------------------------- | -------- |
| `file`   | Path to the function file | Yes      |

**Options**

| Option                          | Alias | Description                                                                                                                                     | Required | Default | Env                                 |
| ------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | ----------------------------------- |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                                                                    | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`      |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                                                               | No       | -       | `TAILOR_PLATFORM_PROFILE`           |
| `--name <NAME>`                 | `-n`  | Deprecated: use `tailor workflow run --job`. Workflow job name to run (matches the `name` field of createWorkflowJob)                           | No       | -       | -                                   |
| `--arg <ARG>`                   | `-a`  | JSON argument to pass to the function                                                                                                           | No       | -       | -                                   |
| `--arg-file <ARG_FILE>`         | -     | Path to a JSON file holding the argument to pass to the function                                                                                | No       | -       | -                                   |
| `--watch`                       | -     | Run the function again each time the file, a file it imports, or the argument file changes                                                      | No       | `false` | -                                   |
| `--async`                       | -     | Run the function as an asynchronous job, which is not bound by the time limit of a synchronous run, and wait for it to finish                   | No       | `false` | -                                   |
| `--interval <INTERVAL>`         | `-i`  | With --async, the polling interval while waiting, at most 1m (e.g., '3s', '500ms', '1m'); 3s when omitted                                       | No       | -       | -                                   |
| `--timeout <TIMEOUT>`           | `-t`  | With --async, the maximum time to wait for the run, not a limit on the function; waits without a limit when omitted (e.g., '30s', '10m')        | No       | -       | -                                   |
| `--machine-user <MACHINE_USER>` | `-m`  | Machine user name for authentication, or `<auth>/<name>` to name its Auth service too. Falls back to the active profile's default machine user. | No       | -       | `TAILOR_PLATFORM_MACHINE_USER_NAME` |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                         | No       | -       | `TAILOR_CONFIG_PATH`                |
| `--allow-schema-drift`          | -     | Run a scaffolded script even when its schema snapshot no longer matches                                                                         | No       | `false` | -                                   |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**Run a resolver with input arguments**

```bash
$ tailor function run resolvers/add.ts --arg '{"a":1,"b":2}'
```

**Run a resolver with input arguments read from a JSON file**

```bash
$ tailor function run resolvers/add.ts --arg-file args/add.json
```

**Run a long script as an asynchronous job and wait for it to finish**

```bash
$ tailor function run scripts/backfill.ts --async --arg '{"from":"2026-01-01"}'
```

**Run a resolver again on every save, with its argument in a temporary file**

```bash
$ tailor function run resolvers/add.ts --watch
```

**Run a pre-bundled .js file directly**

```bash
$ tailor function run build/resolvers/add.js --arg '{"a":1,"b":2}'
```

**Notes**

You can pass either a source file (`.ts`) or a pre-bundled file (`.js`).
When a `.js` file is provided, detection and bundling are skipped and the file is executed as-is.

A script scaffolded by `function scaffold` with a generated `db.ts` is checked against its `db.snapshot.json` before execution and refused on schema drift; pass `--allow-schema-drift` to run it anyway. The check compares table and field structure; hook and validator code changes are not detected.

`--arg-file` reads the argument from a JSON file instead of `--arg`; the two cannot be combined.

`--watch` runs the function, then runs it again each time you save the function file, a project file it imports, or the argument file. Without `--arg-file`, it creates a temporary argument file holding `--arg` (or `{}`), prints its path, and deletes it when you stop the command with Ctrl+C or close the terminal; edit that file to run the function with a new argument. An `--arg-file` must exist when the command starts, and its content is read on every run. With `--watch`, an argument file holding `{}` counts as no argument, so a resolver without an input schema runs without the warning that the argument is ignored.

Each run prints a `-->` line when the Platform accepts it and a `<--` line with `[OK]` or `[FAILED]` when it finishes, followed by its logs and result. Both lines carry the execution ID, which `function logs` accepts. When reading the argument file, loading or bundling the function, or the request to the Platform fails, the command prints an `[ERROR]` line and keeps watching. Until the function loads and bundles again, saving, adding, or deleting a JavaScript or TypeScript file in the project, or adding a JSON file to it, also starts a run, so fixing an imported JavaScript or TypeScript file there, or adding a JavaScript, TypeScript, or JSON file there that an import names, runs the function again. Changing an imported JSON file that was not part of the function's last successful bundle does not start a run, so after fixing one that keeps the function from loading, save the function file again. A save during a run starts one more run after it finishes. With `--json`, each run writes one JSON object per line to stdout, including its `executionId`, and each failure writes an error object to stderr.

A synchronous run is stopped by the Platform when it takes too long. `--async` runs the function as an asynchronous job instead, which the Platform ends after 5 minutes. The command registers the function as a temporary resource, starts it, waits for it to finish, prints its logs and result the way a synchronous run does, and removes the temporary resource; when the Platform does not answer that removal within 30 seconds, the command gives up on it and warns that the resource may remain. `--timeout` limits how long the command waits, not how long the function may run; `--interval` sets how often it checks. When the wait stops (`--timeout` elapsed, or Ctrl+C), the function keeps running and its temporary resource stays in place: the command prints the run ID and the execution ID, `tailor function logs <execution ID>` reads the outcome, and `tailor workflow prune` removes the resource of runs that have finished. A function that is given no argument receives an empty object, as in a synchronous run. `--async` cannot be combined with `--watch` or `--name`; `--timeout` and `--interval` need `--async`.

Changes to `tailor.config.ts`, `tsconfig.json`, `package.json`, env files, and installed packages are not picked up; restart the command after changing them.

`test-run` is a deprecated alias of this command and will be removed in v3.

`--name` is deprecated and will be removed in v3. Use `tailor workflow run <file> --job <name>`, which also runs the jobs the job starts with `.start()`.

> [!WARNING]
> Workflow job `.start()` calls do not work in this mode, with or without `--name`.
> Started jobs are not executed; only the target job's `body` function runs in isolation.

### function scaffold

Scaffold a one-off script to run with `function run`.

**Aliases:** `script`

**Usage**

```
tailor function scaffold [options] <file>
```

**Arguments**

| Argument | Description                                      | Required |
| -------- | ------------------------------------------------ | -------- |
| `file`   | Path to create the script at (must end with .ts) | Yes      |

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--namespace <NAMESPACE>`       | -     | Target TailorDB namespace (required when the config does not pin one)                                   | No       | -       | -                              |
| `--remote`                      | -     | Generate script-scoped DB types from the deployed schema                                                | No       | `false` | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**Scaffold a one-off script (single-namespace project)**

```bash
$ tailor function scaffold scripts/fix-prices.ts
```

**Scaffold a script targeting a specific namespace**

```bash
$ tailor function scaffold scripts/fix-prices.ts --namespace tailordb
```

**Scaffold from a deployed or external namespace**

```bash
$ tailor function scaffold scripts/fix-prices.ts --namespace shared --remote
```

**Notes**

The scaffolded script is a plain default-exported function; execute it with `tailor function run <file>`.

By default, when the project configures `kyselyTypePlugin`, the skeleton imports `getDB()` from the plugin's generated types, or from `@tailor-platform/sdk/plugin/kysely-type/db` when the plugin sets `contentMapper: true`. Without the plugin, the command uses the namespace's local table definitions to write a script-scoped `db.ts` plus a `db.snapshot.json` next to the script; `function run` refuses to run the script when that snapshot no longer matches the deployed or locally defined table and field structure.

Pass `--remote` to generate the script-scoped files from the deployed schema instead, even when `kyselyTypePlugin` is configured. This is required for an external namespace. Re-running the command refreshes `db.ts` and `db.snapshot.json` from the selected source and leaves the script itself untouched.

`script` is a deprecated alias of this command and will be removed in v3.
