---
description: "Reference for the tailor CLI, including usage, global options, JSON output, workspace selection, and an index of every command."
---

# tailor

Tailor Platform SDK - The SDK to work with Tailor Platform

## Usage

```bash
tailor <command> [options]
```

## Global Options

{{politty:global-options}}

### Progress and Detailed Logs

`generate` and `deploy` show progress and failures on stderr. Pass `--verbose` to include
the files each service finds and bundles, plugin table changes, and generated file paths.
Generation reports completion for each plugin that finishes processing its output files.

### JSON Output

For commands that return structured results, passing `--json` writes one parseable JSON document
to stdout on success. Empty successful result sets are emitted as JSON values such as `[]`, not as
human-readable text or empty stdout.

Many commands that change state print a JSON object describing the outcome. Its `changed` field is
`true` when the command did work and `false` when it did nothing, for example because the requested
state was already in place. The other fields identify what the command acted on and report details of
the outcome. Other state-changing commands print a result without `changed`, or do not report a
result yet and leave stdout empty even when `--json` is passed.

List commands return at most `--limit` items. When more exist, the list is followed by a notice on
stderr, `More results exist beyond --limit N. Raise --limit to see more.`, so `--json` output stays a
plain array of the listed items. Log listings such as `executor jobs`, `function logs`, and
`workflow executions` default to `--limit 50`; pass `--limit 0` to list everything.

Set `TAILOR_JSON_OUTPUT=true` (or `1`) to default every command to JSON without passing `--json`
each time. This is intended for agents, scripts, and CI steps that parse CLI output. An explicit
flag always wins, so `--json=false` forces table output even when the variable is enabled. The values
`true`, `True`, `TRUE`, `t`, `T`, and `1` enable JSON; `false`, `False`, `FALSE`, `f`, `F`, and `0`
keep table output. Other values are rejected. JSON mode also disables interactive prompts, so set the
variable per invocation or per job rather than exporting it from a shell profile; a command that
needed a prompt names what selected JSON when it refuses. In JSON mode, pass `--yes` to commands that
ask for confirmation, and pass the options that a command would otherwise prompt for.

When an AI coding agent such as Claude Code, Codex, Cursor, or Gemini CLI runs the CLI, every
command defaults to JSON as if `TAILOR_JSON_OUTPUT=true` were set, and `--help` starts with a short
guide for the agent. The CLI recognizes an agent by the environment variables it sets for the
commands it runs; a non-blank `AI_AGENT` also counts as one. An explicit `--json` or
`TAILOR_JSON_OUTPUT` still wins, so `--json=false` or `TAILOR_JSON_OUTPUT=false` keeps table output
under an agent, and setting `POLITTY_NO_AGENT` to any non-empty value, such as `1`, turns agent
detection off. Set `AI_AGENT` and `POLITTY_NO_AGENT` in the environment itself: values loaded with
`--env-file` do not change agent detection. CLI plugins keep table output under an agent unless they
receive `--json` or `TAILOR_JSON_OUTPUT`, and their `--help` does not include the guide.

Errors, warnings, progress, and diagnostic messages are written to stderr. A command failure under
`--json` or `TAILOR_JSON_OUTPUT` emits a JSON error envelope to stderr, including a failure while
parsing arguments: an unknown option or subcommand, or an option value that fails validation, is
reported as `INVALID_ARGUMENTS`. Failures you can act on — an invalid or missing option, a resource
that does not exist, an invalid configuration, or an unmet precondition — carry a stable `error.code`
such as `PROFILE_NOT_FOUND`, `TAILORDB_NAMESPACE_NOT_FOUND`, or `MIGRATION_SCRIPT_REQUIRED`;
[CLI Error Codes](./cli/error-codes.md) lists every code with what it means. Where a
remediation exists, the envelope also includes
`error.suggestion`, `error.help` (the `--help` invocation for the failing command), `error.next` (a
runnable command), or `error.context`. `error.details`, when present, adds what the message
leaves out, such as the Platform's own message. When the code reports a missing resource, it may say
that the workspace itself does not exist or that you cannot access it; without `error.details`, check
the workspace ID too. `UNEXPECTED_ERROR` marks failures without a dedicated code,
including SDK-internal errors. Diagnostic lines may precede the error envelope, and stdout is not
guaranteed to contain an error object. A failure that points at a file starts its message, in the
envelope and in plain output, with the file's path relative to the working directory and, when
known, the line: `tailordb/order.ts:3: Invalid syntax: Expression expected`.

The exit code separates a mistyped command from a failed one without parsing output: `0` on success,
`2` when the CLI rejects the command line itself, such as an unknown option or subcommand, an
unexpected argument, or an option value that fails validation (including one set through its
environment variable), and `1` for other failures, including checks a command makes after reading
its arguments. A command that only warns about an unknown option or an extra argument keeps
running. Cancelling an interactive prompt exits with `130`, and a CLI plugin exits with its own
code.

When authentication fails, the suggested login keeps the selected profile and env files. For saved
identities, the next step opens login help so you can reuse the original browser or machine-user login method. Permission and
connection failures include guidance in `error.suggestion`; failures with an `RPC_*` code or
`TRANSPORT_DISCONNECTED` also identify the operation and affected resources in `error.context`. A
failure that wraps others, such as `DEPLOY_METADATA_RECOVERY_FAILED`, carries each one in
`error.context` with its own code and recovery information, and `--verbose --json` includes the
stack trace of each.

### Verbose Output

Use `--verbose` to include debug diagnostics and error stack traces. `DEBUG=true` or
`RUNNER_DEBUG=1` also enables verbose output, including stacks in JSON errors. GitHub Actions
sets `RUNNER_DEBUG=1` when debug logging is enabled, so the same command automatically includes
these details in a debug run. `--no-verbose` turns verbose output off even when these are set.
These settings do not enable JSON output; pass `--json` separately.

Capture the original failure's stderr and exit code before retrying. Failures before the CLI starts,
a rejected `--json` or `TAILOR_JSON_OUTPUT` value, argument errors in the bundled CLI plugins, and
the install hint for a CLI plugin that is not installed may still produce plain text when JSON output
is requested. A failed deployment may have already
applied changes, so inspect its output before deciding to run it again.

### GitHub Actions Annotations

When `GITHUB_ACTIONS` is exactly `true`, a command that ends in failure also writes one
`::error::` workflow command to stderr, so the failure appears as an annotation on the run
instead of only inside the scrolled log. The annotation repeats what the CLI already prints:
its `title` is the error code (`AUTH_TOKEN_NOT_FOUND`, `PLUGIN_GENERATION_FAILED`, ...), and its
body carries the same details, suggestion, and next action. Colors are stripped and newlines are
encoded, so the annotation is a single line.

Exactly one annotation is written per failed command, and only for the failure that ends it.
Warnings and individually reported problems stay plain stderr output. The bundled CLI plugins
(`seed`, `setup`, `tailordb-erd`, `studio`, `architecture`) annotate their failures the same way. A command that exits
without reporting through the CLI's error path, such as one relaying a failed remote execution,
writes no annotation.

Set `TAILOR_GITHUB_ACTIONS_ANNOTATIONS=off` to turn annotations off; it takes the other values listed under
[Environment Variables](#environment-variables) too.
Passing `--json`, setting `TAILOR_JSON_OUTPUT`, or the JSON default under an AI coding agent also
suppresses them, so a workflow step that parses JSON output gets only the error envelope on stderr,
even when the command fails during argument parsing.

An annotation does not by itself fail a step: the step still fails on the CLI's exit code, which
is unchanged. Workflows that already echo their own `::error::` around the CLI keep working;
those messages describe the workflow's own checks, which can fail even when the CLI succeeds.

When the failure has a known source, the annotation carries it: `seed validate` reports the
offending JSONL file and line, including a line that is not valid JSON. `seed apply`,
`seed validate --upsert`, and `tailordb migration test --data seed` report the file and line of a
seed row that is not valid JSON or not a JSON object. `seed apply` and `seed validate --upsert` do
the same for a row that lacks `id` or a required field with `--upsert`, and for a row defined in
more than one of the data directories applied together. A rejected config or a TailorDB type,
resolver, executor, workflow, or HTTP adapter file that fails to load reports its file. `deploy`
and `tailordb migration test` report the config, or the resolver or executor file, whichever
holds what to change when an Auth service, IdP, invoker, machine user, or trigger target cannot
be resolved. A `.ts` or
`.mts` file that cannot be parsed — one of those files, the file passed to `function run`, or a
file one of them imports — reports that file and the line it failed on.
Locations are written relative to `GITHUB_WORKSPACE`; a file outside it is annotated without a
location rather than with a path the runner cannot resolve.

For a JSONL file containing a blank line, the annotation's line and the line printed in the report
text differ: the annotation counts every line in the file, while the printed line counts only the
records. The annotation points at the row as an editor numbers it. A line that is not valid JSON is
printed with the line an editor shows, so both agree.

`generate` and `deploy` do not group their per-service progress.

## Common Options

The following options are available for most commands:

| Option           | Short | Description                                                                                               |
| ---------------- | ----- | --------------------------------------------------------------------------------------------------------- |
| `--workspace-id` | `-w`  | Workspace ID (for deployment commands)                                                                    |
| `--profile`      | `-p`  | Workspace profile                                                                                         |
| `--config`       | `-c`  | Path to Tailor config file (default: the nearest `tailor.config.ts` in the current or a parent directory) |
| `--yes`          | `-y`  | Skip confirmation prompts                                                                                 |

### Environment File Loading

Both `--env-file` and `--env-file-if-exists` can be specified multiple times and follow Node.js `--env-file` behavior:

- Variables already set in the environment are **not** overwritten
- Later files override earlier files
- `--env-file` files are loaded first, then `--env-file-if-exists` files
- Loaded values fill options backed by an environment variable, such as `--config` from `TAILOR_CONFIG_PATH`
- Commands the CLI suggests with the run's workspace or profile, and `Next:` commands (`error.next` in JSON output) such as `tailor login` when no token is found, repeat these options with each file's absolute path

```bash
# Load .env (required) and .env.local (optional, if exists)
tailor deploy --env-file .env --env-file-if-exists .env.local

# Load multiple files
tailor deploy --env-file .env --env-file .env.production
```

## Environment Variables

<!-- env-vars:start (generated by `pnpm docs:update`) -->

The CLI reads the environment variables below. A variable whose default is `on` or `off` takes `true`, `t`, `yes`, `y`, `on`, or `1` to turn it on and `false`, `f`, `no`, `n`, `off`, or `0` to turn it off, in any letter case; an empty or other value keeps its default.

| Variable                                     | Description                                                                                                                                                                                               |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TAILOR_PLATFORM_WORKSPACE_ID`               | Workspace ID for deployment commands                                                                                                                                                                      |
| `TAILOR_PLATFORM_ORGANIZATION_ID`            | Organization ID for organization commands                                                                                                                                                                 |
| `TAILOR_PLATFORM_FOLDER_ID`                  | Folder ID for folder commands                                                                                                                                                                             |
| `TAILOR_PLATFORM_TOKEN`                      | Authentication token (alternative to `login`)                                                                                                                                                             |
| `TAILOR_PLATFORM_PROFILE`                    | Workspace profile name                                                                                                                                                                                    |
| `TAILOR_CONFIG_PATH`                         | Path to Tailor config file                                                                                                                                                                                |
| `TAILOR_DTS_PATH`                            | Output path for generated `tailor.d.ts` type definition file                                                                                                                                              |
| `TAILOR_BUILD_OUTPUT_DIR`                    | Directory where the CLI writes build output and caches, such as function bundles. Defaults to `.tailor`                                                                                                   |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID`     | Client ID for `login --machine-user`                                                                                                                                                                      |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET` | Client secret for `login --machine-user`                                                                                                                                                                  |
| `TAILOR_PLATFORM_MACHINE_USER_NAME`          | Default machine user name for `query`, `workflow start`, `workflow run`, `function run`, `machineuser token`; `<auth>/<name>` names its Auth service too                                                  |
| `TAILOR_PLATFORM_URL`                        | Platform API base URL. Saved into profiles created with `profile create --platform-url`                                                                                                                   |
| `TAILOR_PLATFORM_OAUTH2_CLIENT_ID`           | OAuth2 client ID for user login. Saved into profiles created with `profile create --oauth2-client-id`                                                                                                     |
| `TAILOR_PLATFORM_CONSOLE_URL`                | Console base URL. Saved into profiles created with `profile create --console-url`                                                                                                                         |
| `TAILOR_JSON_OUTPUT`                         | Default every command to JSON output, taking the values `--json` takes (see [JSON Output](#json-output))                                                                                                  |
| `TAILOR_BUNDLE_CONCURRENCY`                  | Max concurrent bundle workers for `deploy` (resolvers/executors/workflows). Defaults to CPU count                                                                                                         |
| `TAILOR_APPLY_CONCURRENCY`                   | Max concurrent platform RPCs during `apply`/`deploy`. Defaults to `16`                                                                                                                                    |
| `TAILOR_DEPLOY_BUILD_ONLY`                   | Make `deploy` bundle the functions and exit, without login or a workspace (see [`deploy`](./cli/application.md#deploy)). Defaults to `off`                                                                |
| `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT`            | Default of `--lock-wait-timeout`, such as `5m`: how long to wait for another run's deploy lock or a running TailorDB migration; no wait when unset (see [Deploy lock](./cli/workspace.md#deploy-lock))    |
| `TAILOR_CI_ALLOW_ID_INJECTION`               | Let `deploy` in CI assign an app ID that `.github/tailor.lock` does not record, for pipelines that deploy a fresh application on every run (see [GitHub Actions](./github-actions.md)). Defaults to `off` |
| `TAILOR_INLINE_SOURCEMAP`                    | Embed an inline sourcemap in bundled functions when the config does not set `buildOptions.inlineSourcemap`. Defaults to `on`                                                                              |
| `TAILOR_QUERY_NEWLINE_ON_ENTER`              | In the `query` REPL, make Enter insert a newline and Shift+Enter submit, when `--newline-on-enter` is not passed. Defaults to `on`                                                                        |
| `VISUAL`                                     | Preferred editor for commands that open files (e.g., `vim`, `code`, `nano`)                                                                                                                               |
| `EDITOR`                                     | Editor for commands that open files when `VISUAL` is unset                                                                                                                                                |
| `TAILOR_GITHUB_ACTIONS_ANNOTATIONS`          | GitHub Actions failure annotations. Defaults to `on`                                                                                                                                                      |
| `TAILOR_CRASH_REPORTS_LOCAL`                 | Local crash log writing. Defaults to `on`                                                                                                                                                                 |
| `TAILOR_CRASH_REPORTS_REMOTE`                | Automatic crash report submission. Defaults to `off`                                                                                                                                                      |
| `TAILOR_NOTIFICATION_BANNER`                 | Unread WARNING/CRITICAL notifications listed after a command in an interactive terminal. Defaults to `on`                                                                                                 |
| `XDG_CONFIG_HOME`                            | Absolute path under which the CLI keeps `tailor-platform/` (stored logins, profiles, crash reports, query history). Defaults to `~/.config`                                                               |

<!-- env-vars:end -->

### Authentication Token Priority

Token resolution follows this priority order:

1. `TAILOR_PLATFORM_TOKEN` environment variable
2. Profile specified via `--profile` option or `TAILOR_PLATFORM_PROFILE`
3. Current user from platform config (`$XDG_CONFIG_HOME/tailor-platform/config.yaml`, by default `~/.config/tailor-platform/config.yaml`)

Config-backed login tokens are scoped to the Platform API URL. Profiles with `--platform-url` use the token saved for that URL, so switching profiles can also switch between Platform API environments.

### Workspace ID Priority

Workspace ID resolution follows this priority order:

1. `--workspace-id` command option
2. `TAILOR_PLATFORM_WORKSPACE_ID` environment variable, set in the shell or with `--env-file`
3. Profile specified via `--profile` option or `TAILOR_PLATFORM_PROFILE`
4. For `deploy` only, the workspace last selected for the config (see Workspace Selection under [`deploy`](./cli/application.md#deploy))

Without `--workspace-id`, a profile passed with `--profile` has to agree with `TAILOR_PLATFORM_WORKSPACE_ID`: when the two name different workspaces, a command that uses a workspace stops with `PROFILE_WORKSPACE_CONFLICT` before it reaches either. Pass `--workspace-id` to choose the workspace, or unset the variable to use the profile's. The variable takes precedence over a profile from `TAILOR_PLATFORM_PROFILE` without stopping.

While the command runs, `TAILOR_PLATFORM_WORKSPACE_ID` holds the resolved ID, so `tailor.config.ts` can [choose values by workspace](./multi-environment.md#choosing-values-by-workspace).

## CLI Plugins (Beta)

> [!WARNING]
> CLI plugins are a **beta** feature. The dispatch behavior and the set of injected environment
> variables may change in a future release.

You can extend the CLI with external plugins, similar to `gh` extensions. When you run a command that
is not a built-in, the CLI looks for an executable named `tailor-<name>` and runs it, forwarding the
remaining arguments:

```bash
# Runs the `tailor-hello` executable with: world --loud
tailor hello world --loud
```

This is how the `@tailor-platform/sdk-plugin-seed` package provides the `seed` commands:

```bash
# Runs `tailor-seed` with: apply
tailor seed apply
```

This also works under a built-in command group. The command path is joined with hyphens, so a plugin
nested under `tailordb` is named `tailor-tailordb-erd`. This is how the
`@tailor-platform/sdk-plugin-tailordb-erd`
package provides the `tailordb erd` commands:

```bash
# Runs `tailor-tailordb-erd` with: export
tailor tailordb erd export
```

Resolution rules:

- **Built-ins always win.** A plugin is only used when no built-in command matches.
- **A command that takes its own arguments is never replaced.** Plugin dispatch applies only to command
  _groups_ (commands that just route to subcommands). A command that performs its own action — including
  one that accepts a positional argument — always runs itself, so a plugin can never shadow an argument value.
- **Lookup order:** the project's `node_modules/.bin` (nearest first, walking up from the current
  directory), then your `PATH`. So a plugin installed as a project dev-dependency takes precedence over a
  globally installed one.
- **Global flags reach the plugin from either side.** `tailor --json tailordb erd export` and
  `tailor tailordb erd export --json` both forward `--json`, and likewise `--verbose` and the
  `--env-file` options. A flag typed before the plugin name is consumed by the host CLI first and
  then forwarded, so when the same flag appears on both sides the later one wins; every
  `--env-file` and `--env-file-if-exists` still loads. A flag the host does not define — including
  one only some commands declare, such as `--profile` — still has to be typed after the plugin's own
  subcommand. `--help` and `--version` are answered by the host CLI and
  never dispatch a plugin. Setting `TAILOR_JSON_OUTPUT=true` also works, which plugins inherit from
  the environment.

Because resolution is based on `node_modules/.bin` and `PATH`, any package manager that populates
`node_modules/.bin` works for project-local plugins — npm, pnpm (its content-addressable store is
transparent here), Bun, and Yarn Classic. The exception is **Yarn Plug'n'Play**, which does not create a
`node_modules` directory: install such plugins globally so they resolve via `PATH`, or use Yarn's
`nodeLinker: node-modules` setting.

Run `tailor plugin list` to see which plugins are discovered and where they resolve from.

While a plugin runs, `tailor` exits when the plugin does. Ctrl+C reaches the plugin directly, so
`tailor` does not pass SIGINT on to it; to stop a plugin through the `tailor` process, send `tailor`
a SIGTERM, which it passes on to the plugin.

### Context passed to plugins

Before running a plugin, the CLI injects the current Tailor Platform context as environment variables so
the plugin does not need to re-implement authentication or re-resolve the active workspace:

| Variable                           | Description                                                              |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `TAILOR_PLATFORM_TOKEN`            | A valid access token (refreshed if needed). Omitted when not logged in.  |
| `TAILOR_PLATFORM_URL`              | The Tailor Platform endpoint in effect                                   |
| `TAILOR_PLATFORM_OAUTH2_CLIENT_ID` | The OAuth2 client ID in effect, for plugins that run their own auth flow |
| `TAILOR_PLATFORM_WORKSPACE_ID`     | The resolved workspace ID, when one can be determined                    |
| `TAILOR_PLATFORM_USER`             | The active user (email when known), when logged in                       |
| `TAILOR_CONFIG_PATH`               | Path to the resolved Tailor config file, when found                      |
| `TAILOR_VERSION`                   | The `tailor` version that invoked the plugin                             |
| `TAILOR_BIN`                       | Path to the `tailor` executable, for calling back into the CLI           |

The token, workspace ID, and user are best-effort: whatever the current context can resolve is injected,
and auth-free plugins still run when you are not logged in. The user is not injected when the token comes
from `TAILOR_PLATFORM_TOKEN`, since that token does not belong to a logged-in user. When the plugin's arguments
include `--env-file` or `--env-file-if-exists`, the CLI loads those files before resolving the context, so
the values they set apply as they would to any other command. When the arguments include a `--profile` for
another workspace than `TAILOR_PLATFORM_WORKSPACE_ID` names, the plugin gets the variable's value; a plugin
command defined with `defineAppCommand` from `@tailor-platform/sdk/cli` stops with
`PROFILE_WORKSPACE_CONFLICT` when it calls `loadWorkspaceId`, unless the arguments include `--workspace-id`. A
plugin that calls back into the CLI with another profile passes `--workspace-id` too. A long-running plugin
(or one started on its own) can obtain a fresh token at any time with `tailor auth token`, which prints a
valid access token to stdout, refreshing it first if it expires within five minutes.

## Commands

{{politty:index}}
