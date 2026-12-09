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

<a id="global-options"></a>

| Option                                      | Alias | Description                                                    | Required | Default | Env                  |
| ------------------------------------------- | ----- | -------------------------------------------------------------- | -------- | ------- | -------------------- |
| `--env-file <ENV_FILE>`                     | `-e`  | Path to an environment file, repeatable (error if not found)   | No       | -       | -                    |
| `--env-file-if-exists <ENV_FILE_IF_EXISTS>` | -     | Path to an environment file, repeatable (ignored if not found) | No       | -       | -                    |
| `--verbose` / `--no-verbose`                | -     | Enable verbose logging                                         | No       | `false` | -                    |
| `--json` / `--no-json`                      | `-j`  | Output as JSON                                                 | No       | `false` | `TAILOR_JSON_OUTPUT` |

### Progress and Detailed Logs

`generate` and `deploy` show service progress and failures on stderr. Pass `--verbose`
to include individual loaded files, plugin table changes, and generated file paths.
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
such as `PROFILE_NOT_FOUND`, `TAILORDB_NAMESPACE_NOT_FOUND`, or `MIGRATION_SCRIPT_REQUIRED`
([Migration Error Codes](#migration-error-codes-beta) lists the codes for migrations). Where a
remediation exists, the envelope also includes
`error.suggestion`, `error.help` (the `--help` invocation for the failing command), `error.next` (a
runnable command), or `error.context`. `UNEXPECTED_ERROR` marks failures without a dedicated code,
including SDK-internal errors. Diagnostic lines may precede the error envelope, and stdout is not
guaranteed to contain an error object. A failure that points at a file starts its message, in the
envelope and in plain output, with the file's path relative to the working directory and, when
known, the line: `tailordb/order.ts:3: Invalid syntax: Expression expected`.

`DEFINITION_NAME_DUPLICATE` reports names shared by multiple TailorDB types, resolvers in one namespace,
executors, workflow jobs, HTTP adapters, IdPs, static websites, or AI Gateways. `error.context.kind` identifies
the kind, and `error.context.duplicates` lists each duplicated name and its definitions, including
`file` and `exportName` when available. For IdPs, static websites, and AI Gateways, each definition also has a
`path` array identifying the config entry, such as `["staticWebsites", 2]`.

`FRONTEND_SITE_DUPLICATE` means `frontendPlugin()` selects a site more than once.
`error.context.pluginId` identifies the plugin, and `error.context.duplicates` lists each
duplicated `name` with its zero-based argument `indices`. Configure each site only once.

The exit code separates a mistyped command from a failed one without parsing output: `0` on success,
`2` when the CLI rejects the command line itself, such as an unknown option or subcommand, an
unexpected argument, or an option value that fails validation (including one set through its
environment variable), and `1` for other failures, including checks a command makes after reading
its arguments. A command that only warns about an unknown option or an extra argument keeps
running. Cancelling an interactive prompt exits with `130`, and a CLI plugin exits with its own
code.

Authentication failures distinguish missing credentials (`AUTH_TOKEN_NOT_FOUND`), a missing saved
user (`AUTH_USER_NOT_FOUND`), an expired token (`AUTH_TOKEN_EXPIRED`), and a failed token refresh
(`AUTH_TOKEN_REFRESH_FAILED`). `CONFIG_LOCK_TIMEOUT` means another `tailor` command kept the saved
credentials locked for too long; `error.context.lockPath` names the lock file to delete if no other
command is running. Login recovery preserves the selected profile and env files. For saved identities,
the next step opens login help so you can reuse the original browser or machine-user login method. Permission and
connection failures include guidance in `error.suggestion`; API failures also identify the operation
and affected resources in `error.context`.

A table update that makes a field required while records have no value for it fails with
`TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES` in `tailor deploy`, `tailor tailordb migration sync`, and
`tailor tailordb migration resolve`, and `error.suggestion` says how to proceed. When a deploy
reports that failure as `MIGRATION_ROLLED_BACK` or `MIGRATION_PARTIALLY_APPLIED` instead (see
[Migration Error Codes](#migration-error-codes-beta)), the `error.suggestion` of that error ends
with the same advice.

If deployment fails and saving recovery metadata also fails, `DEPLOY_METADATA_RECOVERY_FAILED`
includes separate `error.context.apply` and `error.context.recovery` errors, each retaining its code
and available recovery information. Inspect the current resource state before retrying: some writes
may have completed. `--verbose --json` additionally includes stack traces for both causes.

When `tailor deploy` finds values the Tailor Platform would reject, it stops before applying
anything and reports `DEPLOY_VALIDATION_FAILED`. `error.context.issues` lists every rejected
value across all configs in the run, each with its `application`, `resourceType`, `name`,
`action`, `fieldPath`, and `message`. `resourceType` is a resource type id such as `idp.client`,
`action` is `create`, `update`, or `replace`, and `fieldPath` is a dotted field path in the
request sent to the Platform, such as `tailordb_type.name`. The IdP email-domain check instead
uses the config field path `userAuthPolicy.allowedEmailDomains`.

Generation hook failures use `PLUGIN_GENERATION_FAILED`. The error includes the failed hook
and each failing plugin's ID and error in `error.context.failures`; successful plugins are
excluded from that list.

#### Migration Error Codes (Beta)

`tailor deploy` and the `tailor tailordb migration` commands report these codes when migration
files, the migration state of a namespace, or a migration run stops them. Each entry says what
happened; the next step, where one exists, is in `error.suggestion` and `error.next`. `tailor
tailordb migration test` deploys the pending migrations to a test workspace, so it can also report
the `tailor deploy` codes. See [TailorDB Migrations](./services/tailordb/migration.md) and
[Operating TailorDB Migrations](./services/tailordb/migration-operations.md) for the terms used here.

Migration files, reported by `tailor deploy` and by the `tailor tailordb migration` commands that
read them:

- `MIGRATION_DIRECTORY_CONFLICT`: two or more namespaces use the same migrations directory.
- `MIGRATION_FILES_INVALID`: a migrations directory has no `0000/schema.json`, a gap or a duplicate
  in its numbering, or a migration without `diff.json`.
- `MIGRATION_FILE_INVALID`: a `schema.json` or `diff.json` is not valid JSON or does not have the
  expected structure.
- `MIGRATION_FILE_VERSION_UNSUPPORTED`: a migration file uses a format version that this SDK version
  does not support.

`tailor deploy`, checked while planning, so `--dry-run` reports them too:

- `MIGRATION_SCHEMA_CHECK_FAILED`: the local table definitions have changes that no migration file
  records.
- `MIGRATION_REMOTE_DRIFT`: the workspace's tables differ from the schema of the migration that its
  checkpoint records.
- `MIGRATION_CHECKPOINT_UNKNOWN`: the workspace's checkpoint is not in the local migration history:
  it is past the latest local migration, or it belongs to another migration history.
- `MIGRATION_SCRIPT_REQUIRED`: a pending migration requires a `migrate.ts`, and it has neither one
  nor a recorded `--no-script` acknowledgment.
- `MIGRATION_SCRIPT_SKIP_CONFLICT`: a pending migration has both a `migrate.ts` and a recorded
  `--no-script` acknowledgment.
- `MIGRATION_SCRIPT_REVIEW_REQUIRED`: a pending migration's `migrate.ts` still has a `TODO()` call
  or review marker that the generated script left.
- `MIGRATION_SCRIPT_INVALID`: a pending migration's `migrate.ts` cannot be parsed, or its exports or
  `steps` are not valid.
- `MIGRATION_SCRIPT_BUNDLE_FAILED`: a pending migration's `migrate.ts` could not be bundled.
- `AUTH_CONFIG_REQUIRED`: a pending migration has a `migrate.ts`, but the config defines no auth to
  run it. `error.context.file` names the config.
- `MACHINE_USER_REQUIRED`: a pending migration has a `migrate.ts`, but no machine user is selected
  to run the scripts of its namespace, for example because a workspace config with several Auth
  services sets no `migration.machineUser`. `error.context.file` names the config.
- `MACHINE_USER_NOT_FOUND`: the machine user selected to run a pending migration's `migrate.ts` is
  not defined in auth. `error.context.file` names the config.
- `MACHINE_USER_AMBIGUOUS` (Beta): the machine user selected to run a pending migration's `migrate.ts`
  is defined in several Auth services of a workspace config. `error.context.file` names the config.
- `MIGRATION_OUTCOME_UNSETTLED`: an earlier deploy could not confirm whether a migration's script
  ran, and the migration has not been settled since.
- `MIGRATION_IN_PROGRESS_INVALID`: the migration recorded as in progress cannot be read, is not the
  next pending migration, or no longer exports `steps` although some of its steps ran.
- `MIGRATION_IN_PROGRESS_CONFLICT`: a namespace whose checkpoint the deploy would reset to `0000`
  records a readable in-progress migration, even one its checkpoint already passed.
- `MIGRATION_SKIP_STEPS_FORMAT_INVALID`: a `--migration-skip-steps` entry is not in the form
  `<namespace>/<step>`.
- `MIGRATION_SKIP_STEPS_INVALID`: a `--migration-skip-steps` entry names a namespace that no
  deployed config defines or that has no partially applied migration, or a step that is not in the
  migration, that has no earlier run, or that did not succeed in the earlier run.
- `MIGRATION_SKIP_STEPS_UNVERIFIED`: the step results of the earlier run could not be read, so the
  steps passed to `--migration-skip-steps` could not be checked.

`tailor deploy`, while applying:

- `DEPLOY_PLAN_STALE`: the migration files, a checkpoint reset, or the tables to delete changed
  after the deploy was planned. `tailor tailordb migration test` reports it when the migration
  files changed after it planned its deploy.
- `MIGRATION_HISTORY_INVALID`: the schema before a pending migration could not be rebuilt from the
  migration files.
- `MIGRATION_CHECKPOINT_CONFLICT`: a namespace's checkpoint or migration history changed while the
  deploy ran, for example because another deploy moved it.
- `MIGRATION_CHECKPOINT_UNVERIFIED`: the deploy could not read a namespace's checkpoint to confirm
  that it had not changed.
- `MIGRATION_FAILED`: a migration's script failed, and the deploy rolled the migration back to the
  previous checkpoint.
- `MIGRATION_ROLLED_BACK`: a migration whose `migrate.ts` exports `steps` and
  `onFailure = "rollback"` failed, and the deploy rolled it back to the previous checkpoint.
- `MIGRATION_PARTIALLY_APPLIED`: a migration stopped partway and stays in progress: a `steps`
  migration failed after some of its steps may have been applied, or the deploy could not clear
  the in-progress record of a failed migration, so its schema was not rolled back.
- `MIGRATION_OUTCOME_UNKNOWN`: the deploy could not confirm whether a migration's script started or
  finished, or whether an earlier run of the script is still running.
- `MIGRATION_LOCAL_DEFINITIONS_FAILED`: with `--no-schema-check`, a local table definition that the
  pending migrations do not include could not be applied after the migrations completed.
- `MIGRATION_RESTORE_FAILED`: the settings of some tables, such as their maintenance mode, could not
  be restored after the migrations. When a migration had already failed, the deploy reports that
  failure instead and puts this error in its `error.context.restoration`.

`MIGRATION_FAILED`, `MIGRATION_ROLLED_BACK`, `MIGRATION_PARTIALLY_APPLIED`, and
`MIGRATION_OUTCOME_UNKNOWN` name the migration in `error.context.namespace` and
`error.context.migrationNumber`, unless the error carries `error.context.restoration`.

`tailor tailordb migration` commands:

- `MIGRATION_CONFIG_NOT_FOUND`: no TailorDB namespace in the config has `migration` configured.
- `MIGRATION_VALIDATION_FAILED`: `validate` found a problem in at least one namespace. Its result
  lists the problems of each namespace, including the migration file and deploy checks above.
- `MIGRATION_STATUS_FAILED`: `status` could not report at least one namespace, for example because
  its migration files are invalid, its migration history differs from the workspace's, or its
  checkpoint is past the latest local migration. A namespace still at the checkpoint and migration
  history that the local baseline replaced is not a failure: `status` reports the reset the next
  deploy makes, unless the namespace records a migration in progress, which keeps that deploy from
  resetting the checkpoint.
- `MIGRATION_IN_PROGRESS`: `rebaseline`, `sync`, or `test` found a migration in progress in the
  namespace: partially applied steps, a script run that is not settled, or an in-progress record
  that cannot be read.
- `MIGRATION_HISTORY_MISMATCH`: replaying the local migration files does not reproduce the current
  local table definitions (`rebaseline`, `sync`, `resolve`).
- `MIGRATION_BASELINE_NOT_FOUND`: the namespace has no `0000` migration to rebuild its schema from.
- `MIGRATION_HISTORY_NOT_FOUND`: `rebaseline` found no migrations for the namespace.
- `MIGRATION_NAMESPACE_NOT_DEPLOYED`: the namespace does not exist in the workspace (`sync`,
  `resolve`).
- `MIGRATION_NOT_FOUND`: the migration that `sync` was given, or that `resolve` would return the
  namespace to, is not in the local migration files.
- `MIGRATION_SYNC_HISTORY_MISMATCH`: the namespace records a different migration history ID, or one
  that cannot be read, and `sync` was run without `--force`.
- `MIGRATION_SYNC_CANCELLED`: the `sync` confirmation was declined.
- `MIGRATION_RESOLVE_DIRECTION_REQUIRED`: `resolve` was not given exactly one of `--rollback`,
  `--complete`, and `--maintenance`.
- `MIGRATION_MAINTENANCE_MODE_RECORDED`: `rebaseline` found a record of tables a deploy left in
  maintenance mode; remove it with `resolve --maintenance` first, or with `deploy` (or `sync` when
  the deploy stops on `MIGRATION_REMOTE_DRIFT`) when it names a checkpoint other than the current one.
- `MIGRATION_RESOLVE_NO_MAINTENANCE_RECORD`: `resolve --maintenance` found no record of tables left
  in maintenance mode at the namespace's current checkpoint.
- `MIGRATION_RESOLVE_MAINTENANCE_IN_PROGRESS`: `resolve --maintenance` found a migration in
  progress; settle it with `--rollback` or `--complete`.
- `MIGRATION_RESOLVE_MAINTENANCE_DRIFT`: with `--maintenance`, a table differs from the checkpoint
  in more than maintenance mode; the command prints the difference.
- `MIGRATION_RESOLVE_MAINTENANCE_CLEANUP_PENDING`: with `--maintenance`, a table that the committed
  migration removes is not deleted yet; a deploy deletes it.
- `MIGRATION_RESOLVE_MAINTENANCE_INTERRUPTED`: with `--maintenance`, a deploy was interrupted before
  it recorded the next migration; settle it with `--rollback`.
- `MIGRATION_RESOLVE_MAINTENANCE_UNVERIFIED`: with `--maintenance`, the tables could not be compared
  with the checkpoint, for example because the local migration files do not reach it.
- `MIGRATION_RESOLVE_NO_IN_PROGRESS`: `resolve` found nothing to settle: no migration is in
  progress in the namespace, and with `--rollback`, no interrupted deploy left the pre-migration
  schema of a migration either.
- `MIGRATION_RESOLVE_RECORD_UNREADABLE`: the namespace's in-progress record cannot be read.
- `MIGRATION_RESOLVE_RECORD_INVALID`: the migration recorded as in progress is not the one after
  the checkpoint.
- `MIGRATION_RESOLVE_HISTORY_MISMATCH`: the namespace records a different migration history ID from
  the local migration files.
- `MIGRATION_EXECUTION_ACTIVE`: the script run of the migration that `resolve` would settle is still
  running.
- `MIGRATION_RESOLVE_STATE_CHANGED`: the namespace's checkpoint, migration history, or in-progress
  record changed while `resolve` was running.
- `MIGRATION_RESOLVE_CANCELLED`: the `resolve` confirmation was declined.
- `REBASELINE_CHECKPOINT_BEHIND`: the workspace's checkpoint is not the latest local migration.
- `REBASELINE_REMOTE_HISTORY_INVALID`: the workspace's migration history ID cannot be read.
- `REBASELINE_REMOTE_HISTORY_MISMATCH`: the workspace records a different migration history ID from
  the local migration files.
- `REBASELINE_REMOTE_SCHEMA_MISMATCH`: the workspace's tables do not match the latest migration.
- `REBASELINE_STATE_CHANGED`: the workspace's migration history ID, the migration files, or the
  local table or config files changed while `rebaseline` waited for confirmation.
- `REBASELINE_CANCELLED`: the `rebaseline` confirmation was declined.
- `REBASELINE_CHECKPOINT_UPDATE_FAILED`: the local migration history was replaced, but resetting
  the workspace's checkpoint to `0000` failed.
- `MIGRATION_TEST_OPTIONS_INVALID`: the options of `test` conflict, for example `--keep-ttl`
  without `--keep`, or `--organization-id` or `--folder-id` does not match the target workspace.
- `MIGRATION_TEST_TARGET_INVALID`: the target workspace is the source workspace.
- `MIGRATION_TEST_REGION_MISMATCH`: with `--data clone`, the target workspace is in a different
  region from the source.
- `MIGRATION_TEST_CLONE_UNSUPPORTED` (Beta): with `--data clone`, a workspace config does not
  deploy exactly one application, or that application does not list every namespace with pending
  migrations. `error.context` lists `applications` and `pendingNamespaces`.
- `MIGRATION_TEST_ASSERT_NAMESPACE_REQUIRED`: `--assert` was given, the pending migrations span
  several namespaces, and `--assert-namespace` was not given.
- `MIGRATION_TEST_NO_PENDING_MIGRATIONS`: the source workspace has no pending migration, or the
  `--assert-namespace` has none.
- `MIGRATION_TEST_SOURCE_CHECKPOINT_MISSING`: a namespace has not been deployed to the source
  workspace.
- `MIGRATION_TEST_SOURCE_INVALID`: a source namespace's tables do not match its checkpoint, or,
  without a checkpoint, do not match `0000`.
- `MIGRATION_TEST_SOURCE_AHEAD`: a source namespace's checkpoint is past the latest local migration.
- `MIGRATION_TEST_SOURCE_REPAIR_PENDING`: a source namespace's checkpoint is waiting for the reset
  to `0000` that a deploy applies after a re-baseline. When any namespace waiting for that reset
  also records a migration in progress, `test` reports the error that deploy stops with instead.
- `MIGRATION_TEST_SOURCE_CLEANUP_PENDING`: a source namespace still has tables that the migration
  at its checkpoint removed.
- `MIGRATION_TEST_SOURCE_CHANGED`: with `--data clone`, the source workspace changed between
  preparing the test and cloning its data.
- `MIGRATION_TEST_SNAPSHOT_NOT_FOUND`: the schema of the latest migration could not be rebuilt from
  the migration files.
- `MIGRATION_TEST_SNAPSHOT_INVALID`: the migration schemas to deploy to the target name a namespace
  that is not in the config.
- `MIGRATION_TEST_CLONE_UNAVAILABLE`: data cloning is not enabled on the Platform.
- `MIGRATION_TEST_CLONE_FAILED`: cloning the source data failed.
- `MIGRATION_TEST_CLONE_TIMEOUT`: cloning the source data did not finish within `--clone-timeout`.
- `SEED_DATA_NOT_FOUND`: with `--data seed`, the seed plugin's `data` directory does not exist.
- `SEED_DATA_INVALID`: with `--data seed`, the seed plugin's `data` path is not a directory, or a
  line of a `data/*.jsonl` file that the test loads is not valid JSON or not a JSON object. For an
  invalid line, `error.context.file` and `error.context.line` name it.
- `MIGRATION_TEST_SEED_FAILED`: the seed script failed.
- `MIGRATION_TEST_ASSERTION_FAILED`: the assertion script failed.
- `MIGRATION_TEST_WORKSPACE_CLEANUP_FAILED`: the test passed, but deleting its temporary workspace
  failed.

Codes of `tailor tailordb migration generate` and `tailor tailordb migration script`, and other
codes for options or arguments that cannot be used, such as a namespace or migration number that
does not exist, are not listed; their messages name the cause.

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

Set `TAILOR_GITHUB_ACTIONS_ANNOTATIONS=false` (also `off`, `no`, or `0`) to turn annotations off.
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

You can use environment variables to configure workspace and authentication:

| Variable                                     | Description                                                                                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TAILOR_PLATFORM_WORKSPACE_ID`               | Workspace ID for deployment commands                                                                                                                     |
| `TAILOR_PLATFORM_ORGANIZATION_ID`            | Organization ID for organization commands                                                                                                                |
| `TAILOR_PLATFORM_FOLDER_ID`                  | Folder ID for folder commands                                                                                                                            |
| `TAILOR_PLATFORM_TOKEN`                      | Authentication token (alternative to `login`)                                                                                                            |
| `TAILOR_PLATFORM_PROFILE`                    | Workspace profile name                                                                                                                                   |
| `TAILOR_CONFIG_PATH`                         | Path to Tailor config file                                                                                                                               |
| `TAILOR_DTS_PATH`                            | Output path for generated `tailor.d.ts` type definition file                                                                                             |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID`     | Client ID for `login --machine-user`                                                                                                                     |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET` | Client secret for `login --machine-user`                                                                                                                 |
| `TAILOR_PLATFORM_MACHINE_USER_NAME`          | Default machine user name for `query`, `workflow start`, `workflow run`, `function run`, `machineuser token`; `<auth>/<name>` names its Auth service too |
| `TAILOR_PLATFORM_URL`                        | Platform API base URL. Saved into profiles created with `profile create --platform-url`                                                                  |
| `TAILOR_PLATFORM_OAUTH2_CLIENT_ID`           | OAuth2 client ID for user login. Saved into profiles created with `profile create --oauth2-client-id`                                                    |
| `TAILOR_PLATFORM_CONSOLE_URL`                | Console base URL. Saved into profiles created with `profile create --console-url`                                                                        |
| `TAILOR_BUNDLE_CONCURRENCY`                  | Max concurrent bundle workers for `deploy` (resolvers/executors/workflows). Defaults to CPU count                                                        |
| `TAILOR_APPLY_CONCURRENCY`                   | Max concurrent platform RPCs during `apply`/`deploy`. Defaults to 16                                                                                     |
| `TAILOR_DEPLOY_BUILD_ONLY`                   | Set to `true` to make `deploy` bundle the functions and exit, without login or a workspace (see [`deploy`](./cli/application.md#deploy))                 |
| `VISUAL` / `EDITOR`                          | Preferred editor for commands that open files (e.g., `vim`, `code`, `nano`)                                                                              |
| `TAILOR_GITHUB_ACTIONS_ANNOTATIONS`          | GitHub Actions failure annotations: `on` (default) or `off`                                                                                              |
| `TAILOR_CRASH_REPORTS_LOCAL`                 | Local crash log writing: `on` (default) or `off`                                                                                                         |
| `TAILOR_CRASH_REPORTS_REMOTE`                | Automatic crash report submission: `off` (default) or `on`                                                                                               |
| `TAILOR_NOTIFICATION_BANNER`                 | Unread WARNING/CRITICAL notifications listed after a command in an interactive terminal: `on` (default) or `off`                                         |
| `XDG_CONFIG_HOME`                            | Absolute path under which the CLI keeps `tailor-platform/` (stored logins, profiles, crash reports, query history). Defaults to `~/.config`              |

### Authentication Token Priority

Token resolution follows this priority order:

1. `TAILOR_PLATFORM_TOKEN` environment variable
2. Profile specified via `--profile` option or `TAILOR_PLATFORM_PROFILE`
3. Current user from platform config (`$XDG_CONFIG_HOME/tailor-platform/config.yaml`, by default `~/.config/tailor-platform/config.yaml`)

Config-backed login tokens are scoped to the Platform API URL. Profiles with `--platform-url` use the token saved for that URL, so switching profiles can also switch between Platform API environments.

### Workspace ID Priority

Workspace ID resolution follows this priority order:

1. `--workspace-id` command option
2. `TAILOR_PLATFORM_WORKSPACE_ID` environment variable
3. Profile specified via `--profile` option or `TAILOR_PLATFORM_PROFILE`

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
the values they set apply as they would to any other command. A long-running plugin (or one started on its
own) can obtain a fresh token at any time with `tailor auth token`, which prints a valid access token to
stdout, refreshing it first if it expires within five minutes.

## Commands

### [Application Commands](./cli/application.md)

Commands for managing Tailor Platform applications (work with `tailor.config.ts`).

| Command                                         | Description                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| [init](./cli/application.md#init)               | Initialize a new project using create-sdk.                          |
| [generate](./cli/application.md#generate)       | Generate files using Tailor configuration.                          |
| [deploy](./cli/application.md#deploy)           | Deploy your application by applying the Tailor configuration.       |
| [remove](./cli/application.md#remove)           | Remove all resources managed by the application from the workspace. |
| [show](./cli/application.md#show)               | Show information about the deployed application.                    |
| [open](./cli/application.md#open)               | Open Tailor Platform Console.                                       |
| [api](./cli/application.md#api)                 | Call Tailor Platform API endpoints directly.                        |
| [api inspect](./cli/application.md#api-inspect) | Print the input message tree of an OperatorService endpoint.        |
| [api list](./cli/application.md#api-list)       | List all invocable OperatorService methods.                         |

### [TailorDB Commands](./cli/tailordb.md)

Commands for managing TailorDB tables, data, and schema migrations.

| Command                                                                                          | Description                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [tailordb](./cli/tailordb.md#tailordb)                                                           | Manage TailorDB tables and data.                                                                                                                               |
| [tailordb truncate](./cli/tailordb.md#tailordb-truncate)                                         | Truncate (delete all records from) TailorDB tables.                                                                                                            |
| [tailordb migration](./cli/tailordb.md#tailordb-migration)                                       | Manage TailorDB schema migrations (beta).                                                                                                                      |
| [tailordb migration generate](./cli/tailordb.md#tailordb-migration-generate)                     | Generate migration files by detecting schema differences between current local tables and the previous migration snapshot.                                     |
| [tailordb migration rebaseline](./cli/tailordb.md#tailordb-migration-rebaseline)                 | Collapse the full migration history into a new 0000 baseline.                                                                                                  |
| [tailordb migration resolve](./cli/tailordb.md#tailordb-migration-resolve)                       | Settle a migration that a failed deploy left partially applied, or whose run a deploy could not confirm.                                                       |
| [tailordb migration script](./cli/tailordb.md#tailordb-migration-script)                         | Add a migration script (migrate.ts) template to an existing migration directory, or record with --no-script that a migration intentionally has none.           |
| [tailordb migration status](./cli/tailordb.md#tailordb-migration-status)                         | Show the current migration status for TailorDB namespaces, including applied and pending migrations.                                                           |
| [tailordb migration sync](./cli/tailordb.md#tailordb-migration-sync)                             | Sync remote TailorDB schema and checkpoint to a local migration snapshot to recover from schema drift or a checkpoint outside the local history.               |
| [tailordb migration test](./cli/tailordb.md#tailordb-migration-test)                             | Test pending migrations with seed fixtures or cloned data in a temporary workspace.                                                                            |
| [tailordb migration validate](./cli/tailordb.md#tailordb-migration-validate)                     | Run the migration and schema-drift checks that 'deploy' runs before changing anything, without deploying, and exit with a non-zero code when issues are found. |
| [tailordb replication](./cli/tailordb.md#tailordb-replication)                                   | Inspect and repair replications of TailorDB tables into BigQuery.                                                                                              |
| [tailordb replication list](./cli/tailordb.md#tailordb-replication-list)                         | List the TailorDB replications in the workspace.                                                                                                               |
| [tailordb replication status](./cli/tailordb.md#tailordb-replication-status)                     | Show the state of each table a TailorDB replication writes.                                                                                                    |
| [tailordb replication repair](./cli/tailordb.md#tailordb-replication-repair)                     | Rewrite tables of a TailorDB replication from their records.                                                                                                   |
| [tailordb replication destination](./cli/tailordb.md#tailordb-replication-destination)           | Inspect the BigQuery datasets TailorDB replications write into.                                                                                                |
| [tailordb replication destination list](./cli/tailordb.md#tailordb-replication-destination-list) | List the TailorDB replication destinations in the workspace.                                                                                                   |

### [Data Commands](./cli/data.md)

Commands for managing application data across workspaces.

| Command                                                | Description                                                                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [data](./cli/data.md#data)                             | Manage application data across workspaces.                                                                       |
| [data clone](./cli/data.md#data-clone)                 | Clone the data of an application (TailorDB namespaces registered in its subgraph) from one workspace to another. |
| [data operation](./cli/data.md#data-operation)         | Inspect asynchronous application data operations.                                                                |
| [data operation get](./cli/data.md#data-operation-get) | Show the status of a data clone, or wait for it to finish.                                                       |

### [Query Commands](./cli/query.md)

Run ad-hoc SQL/GraphQL queries or enter the interactive REPL.

| Command                       | Description            |
| ----------------------------- | ---------------------- |
| [query](./cli/query.md#query) | Run SQL/GraphQL query. |

### [User & Auth Commands](./cli/user.md)

Commands for authentication and user management.

| Command                                          | Description                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| [login](./cli/user.md#login)                     | Login to Tailor Platform.                                                                                    |
| [logout](./cli/user.md#logout)                   | Logout from Tailor Platform.                                                                                 |
| [auth](./cli/user.md#auth)                       | Authentication helpers for scripts and plugins.                                                              |
| [auth status](./cli/user.md#auth-status)         | Show the active Tailor Platform authentication status without printing tokens.                               |
| [auth token](./cli/user.md#auth-token)           | Print a valid Tailor Platform access token to stdout, refreshing it first if it expires within five minutes. |
| [user](./cli/user.md#user)                       | Manage Tailor Platform users.                                                                                |
| [user current](./cli/user.md#user-current)       | Show current user.                                                                                           |
| [user list](./cli/user.md#user-list)             | List all users.                                                                                              |
| [user pat](./cli/user.md#user-pat)               | Manage personal access tokens.                                                                               |
| [user pat create](./cli/user.md#user-pat-create) | Create a new personal access token.                                                                          |
| [user pat delete](./cli/user.md#user-pat-delete) | Delete a personal access token.                                                                              |
| [user pat list](./cli/user.md#user-pat-list)     | List all personal access tokens.                                                                             |
| [user pat update](./cli/user.md#user-pat-update) | Update a personal access token (delete and recreate).                                                        |
| [user switch](./cli/user.md#user-switch)         | Set current user.                                                                                            |
| [user update](./cli/user.md#user-update)         | Set the current user's default organization and folder for new workspaces.                                   |

### [Organization Commands](./cli/organization.md)

Commands for managing organizations and folders.

| Command                                                                        | Description                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------ |
| [organization](./cli/organization.md#organization)                             | Manage Tailor Platform organizations.            |
| [organization folder](./cli/organization.md#organization-folder)               | Manage organization folders.                     |
| [organization folder create](./cli/organization.md#organization-folder-create) | Create a new folder in an organization.          |
| [organization folder delete](./cli/organization.md#organization-folder-delete) | Delete a folder from an organization.            |
| [organization folder get](./cli/organization.md#organization-folder-get)       | Show detailed information about a folder.        |
| [organization folder list](./cli/organization.md#organization-folder-list)     | List folders in an organization.                 |
| [organization folder update](./cli/organization.md#organization-folder-update) | Update a folder's name.                          |
| [organization get](./cli/organization.md#organization-get)                     | Show detailed information about an organization. |
| [organization list](./cli/organization.md#organization-list)                   | List organizations you belong to.                |
| [organization tree](./cli/organization.md#organization-tree)                   | Display organization folder hierarchy as a tree. |
| [organization update](./cli/organization.md#organization-update)               | Update an organization's name.                   |

### [Workspace Commands](./cli/workspace.md)

Commands for managing workspaces and profiles.

| Command                                                           | Description                                                                                    |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [workspace](./cli/workspace.md#workspace)                         | Manage Tailor Platform workspaces.                                                             |
| [workspace app](./cli/workspace.md#workspace-app)                 | Manage workspace applications                                                                  |
| [workspace app health](./cli/workspace.md#workspace-app-health)   | Check application schema health                                                                |
| [workspace app list](./cli/workspace.md#workspace-app-list)       | List applications in a workspace                                                               |
| [workspace create](./cli/workspace.md#workspace-create)           | Create a new Tailor Platform workspace.                                                        |
| [workspace delete](./cli/workspace.md#workspace-delete)           | Delete a Tailor Platform workspace.                                                            |
| [workspace get](./cli/workspace.md#workspace-get)                 | Show detailed information about a workspace                                                    |
| [workspace list](./cli/workspace.md#workspace-list)               | List all Tailor Platform workspaces.                                                           |
| [workspace prune](./cli/workspace.md#workspace-prune)             | Delete stale temporary workspaces, by name and age or by the expiry each recorded at creation. |
| [workspace restore](./cli/workspace.md#workspace-restore)         | Restore a deleted workspace                                                                    |
| [workspace ttl](./cli/workspace.md#workspace-ttl)                 | Manage when a workspace becomes prunable.                                                      |
| [workspace ttl clear](./cli/workspace.md#workspace-ttl-clear)     | Drop a workspace's recorded prune expiry.                                                      |
| [workspace ttl set](./cli/workspace.md#workspace-ttl-set)         | Record when a workspace becomes prunable, replacing any expiry it already records.             |
| [workspace user](./cli/workspace.md#workspace-user)               | Manage workspace users                                                                         |
| [workspace user invite](./cli/workspace.md#workspace-user-invite) | Invite a user to a workspace                                                                   |
| [workspace user list](./cli/workspace.md#workspace-user-list)     | List users in a workspace                                                                      |
| [workspace user remove](./cli/workspace.md#workspace-user-remove) | Remove a user from a workspace                                                                 |
| [workspace user update](./cli/workspace.md#workspace-user-update) | Update a user's role in a workspace                                                            |
| [profile](./cli/workspace.md#profile)                             | Manage workspace profiles (user + workspace combinations).                                     |
| [profile create](./cli/workspace.md#profile-create)               | Create a new profile.                                                                          |
| [profile delete](./cli/workspace.md#profile-delete)               | Delete a profile.                                                                              |
| [profile list](./cli/workspace.md#profile-list)                   | List all profiles.                                                                             |
| [profile update](./cli/workspace.md#profile-update)               | Update profile properties.                                                                     |

### [Auth Resource Commands](./cli/auth.md)

Commands for managing Auth service resources.

| Command                                                              | Description                                                                                       |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [authconnection](./cli/auth.md#authconnection)                       | Manage auth connections.                                                                          |
| [authconnection authorize](./cli/auth.md#authconnection-authorize)   | Authorize an auth connection via OAuth2 flow.                                                     |
| [authconnection delete](./cli/auth.md#authconnection-delete)         | Delete an auth connection entirely.                                                               |
| [authconnection list](./cli/auth.md#authconnection-list)             | List all auth connections.                                                                        |
| [authconnection open](./cli/auth.md#authconnection-open)             | Open the auth connections page in the Tailor Platform Console.                                    |
| [authconnection revoke](./cli/auth.md#authconnection-revoke)         | Revoke an auth connection's tokens (keeps the connection; use 'delete' to remove it).             |
| [machineuser](./cli/auth.md#machineuser)                             | Manage machine users in your Tailor Platform application.                                         |
| [machineuser list](./cli/auth.md#machineuser-list)                   | List the machine users of the Auth services the config uses.                                      |
| [machineuser rotate-secret](./cli/auth.md#machineuser-rotate-secret) | Replace a machine user's client secret, keeping its client ID.                                    |
| [machineuser token](./cli/auth.md#machineuser-token)                 | Get an access token for a machine user.                                                           |
| [oauth2client](./cli/auth.md#oauth2client)                           | Manage OAuth2 clients in your Tailor Platform application.                                        |
| [oauth2client list](./cli/auth.md#oauth2client-list)                 | List the OAuth2 clients of the Auth services the config uses.                                     |
| [oauth2client get](./cli/auth.md#oauth2client-get)                   | Get OAuth2 client credentials (including client secret).                                          |
| [idpclient](./cli/auth.md#idpclient)                                 | Manage IdP clients in your Tailor Platform application.                                           |
| [idpclient resync-secret](./cli/auth.md#idpclient-resync-secret)     | Write an IdP client's current secret to the vault tailor deploy creates for it, without rotating. |
| [idpclient rotate-secret](./cli/auth.md#idpclient-rotate-secret)     | Replace an IdP client's client secret, keeping its client ID.                                     |

### [Workflow Commands](./cli/workflow.md)

Commands for managing workflows and executions.

| Command                                                      | Description                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| [workflow](./cli/workflow.md#workflow)                       | Manage workflows and workflow executions.                                                  |
| [workflow list](./cli/workflow.md#workflow-list)             | List all workflows in the workspace.                                                       |
| [workflow get](./cli/workflow.md#workflow-get)               | Get workflow details.                                                                      |
| [workflow start](./cli/workflow.md#workflow-start)           | Start a workflow execution.                                                                |
| [workflow run](./cli/workflow.md#workflow-run)               | Run a workflow job with the jobs it starts, as a temporary workflow without deploying.     |
| [workflow scaffold](./cli/workflow.md#workflow-scaffold)     | Scaffold a workflow definition to run with `workflow run`.                                 |
| [workflow prune](./cli/workflow.md#workflow-prune)           | Remove the temporary resources that `workflow run` and `function run --async` left behind. |
| [workflow wait](./cli/workflow.md#workflow-wait)             | Wait for a workflow execution.                                                             |
| [workflow executions](./cli/workflow.md#workflow-executions) | List or get workflow executions.                                                           |
| [workflow resume](./cli/workflow.md#workflow-resume)         | Resume a failed or pending workflow execution.                                             |

### [Function Commands](./cli/function.md)

Commands for managing function registries and viewing function execution logs.

| Command                                                  | Description                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------- |
| [function](./cli/function.md#function)                   | Manage functions                                                |
| [function get](./cli/function.md#function-get)           | Get a function registry by name                                 |
| [function list](./cli/function.md#function-list)         | List function registries in a workspace                         |
| [function logs](./cli/function.md#function-logs)         | List or get function execution logs.                            |
| [function run](./cli/function.md#function-run)           | Run a function on the Tailor Platform server without deploying. |
| [function scaffold](./cli/function.md#function-scaffold) | Scaffold a one-off script to run with `function run`.           |

### [Executor Commands](./cli/executor.md)

Commands for managing executors and executor jobs.

| Command                                                          | Description                                   |
| ---------------------------------------------------------------- | --------------------------------------------- |
| [executor](./cli/executor.md#executor)                           | Manage executors                              |
| [executor list](./cli/executor.md#executor-list)                 | List all executors                            |
| [executor get](./cli/executor.md#executor-get)                   | Get executor details                          |
| [executor jobs](./cli/executor.md#executor-jobs)                 | List or get executor jobs.                    |
| [executor trigger](./cli/executor.md#executor-trigger)           | Trigger an executor manually.                 |
| [executor webhook](./cli/executor.md#executor-webhook)           | Manage executor webhooks                      |
| [executor webhook list](./cli/executor.md#executor-webhook-list) | List executors with incoming webhook triggers |

### [Secret Commands](./cli/secret.md)

Commands for managing secrets and vaults.

| Command                                                    | Description                                      |
| ---------------------------------------------------------- | ------------------------------------------------ |
| [secret](./cli/secret.md#secret)                           | Manage Secret Manager vaults and secrets.        |
| [secret create](./cli/secret.md#secret-create)             | Create a secret in a vault.                      |
| [secret delete](./cli/secret.md#secret-delete)             | Delete a secret in a vault.                      |
| [secret list](./cli/secret.md#secret-list)                 | List all secrets in a vault.                     |
| [secret update](./cli/secret.md#secret-update)             | Update a secret in a vault.                      |
| [secret vault](./cli/secret.md#secret-vault)               | Manage Secret Manager vaults.                    |
| [secret vault create](./cli/secret.md#secret-vault-create) | Create a new Secret Manager vault.               |
| [secret vault delete](./cli/secret.md#secret-vault-delete) | Delete a Secret Manager vault.                   |
| [secret vault list](./cli/secret.md#secret-vault-list)     | List all Secret Manager vaults in the workspace. |

### [Static Website Commands](./cli/staticwebsite.md)

Commands for managing and deploying static websites.

| Command                                                                       | Description                                           |
| ----------------------------------------------------------------------------- | ----------------------------------------------------- |
| [staticwebsite](./cli/staticwebsite.md#staticwebsite)                         | Manage static websites in your workspace.             |
| [staticwebsite deploy](./cli/staticwebsite.md#staticwebsite-deploy)           | Deploy a static website from a local build directory. |
| [staticwebsite list](./cli/staticwebsite.md#staticwebsite-list)               | List all static websites in a workspace.              |
| [staticwebsite domain](./cli/staticwebsite.md#staticwebsite-domain)           | Manage custom domains for static websites.            |
| [staticwebsite domain get](./cli/staticwebsite.md#staticwebsite-domain-get)   | Get details of a custom domain.                       |
| [staticwebsite domain list](./cli/staticwebsite.md#staticwebsite-domain-list) | List custom domains for a static website.             |
| [staticwebsite get](./cli/staticwebsite.md#staticwebsite-get)                 | Get details of a specific static website.             |

### [Crash Report Commands](./cli/crashreport.md)

Commands for managing crash reports.

| Command                                                   | Description                                    |
| --------------------------------------------------------- | ---------------------------------------------- |
| [crashreport](./cli/crashreport.md#crashreport)           | Manage crash reports.                          |
| [crashreport list](./cli/crashreport.md#crashreport-list) | List local crash report files.                 |
| [crashreport send](./cli/crashreport.md#crashreport-send) | Submit a crash report to help improve the SDK. |

### [Notification Commands](./cli/notification.md)

Commands for reading platform notifications.

| Command                                                            | Description                                  |
| ------------------------------------------------------------------ | -------------------------------------------- |
| [notification](./cli/notification.md#notification)                 | Read the platform notifications sent to you. |
| [notification dismiss](./cli/notification.md#notification-dismiss) | Remove a notification from your inbox.       |
| [notification list](./cli/notification.md#notification-list)       | List the notifications in your inbox.        |
| [notification read](./cli/notification.md#notification-read)       | Show a notification and mark it as read.     |

### [Upgrade Commands](./cli/upgrade.md)

Commands for upgrading SDK versions with automated code migration.

| Command                             | Description                                                  |
| ----------------------------------- | ------------------------------------------------------------ |
| [upgrade](./cli/upgrade.md#upgrade) | Run codemods to upgrade your project to a newer SDK version. |

### [Skills Commands](./cli/skills.md)

Commands for managing Tailor SDK agent skills.

| Command                                        | Description                                                                                                 |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [skills](./cli/skills.md#skills)               | Manage Tailor SDK agent skills.                                                                             |
| [skills add](./cli/skills.md#skills-add)       | Install Tailor SDK agent skills.                                                                            |
| [skills agents](./cli/skills.md#skills-agents) | Write or remove the block that points AGENTS.md and an existing CLAUDE.md at the docs of the installed SDK. |
| [skills list](./cli/skills.md#skills-list)     | List Tailor SDK agent skills.                                                                               |
| [skills remove](./cli/skills.md#skills-remove) | Remove installed Tailor SDK agent skills.                                                                   |
| [skills sync](./cli/skills.md#skills-sync)     | Remove and reinstall Tailor SDK agent skills.                                                               |

### [Plugin Commands](./cli/plugin.md)

Discover and inspect CLI plugins (external `tailor-<name>` executables).

| Command                                    | Description                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| [plugin](./cli/plugin.md#plugin)           | Manage and inspect CLI plugins (beta).                                                   |
| [plugin list](./cli/plugin.md#plugin-list) | List discovered plugins (executables named `<cli>-<name>` on PATH or node_modules/.bin). |

### [Completion](./cli/completion.md)

Generate shell completion scripts for bash, zsh, and fish.

| Command                                      | Description                      |
| -------------------------------------------- | -------------------------------- |
| [completion](./cli/completion.md#completion) | Generate shell completion script |
