---
description: "Create, generate, deploy, inspect, and remove the application defined in tailor.config.ts, and call Tailor Platform APIs directly with tailor api."
---

# Application Commands

Commands for managing Tailor Platform applications. These commands work with `tailor.config.ts`.

## init

Initialize a new project using create-sdk.

**Usage**

```
tailor init [options] [name]
```

**Arguments**

| Argument | Description  | Required |
| -------- | ------------ | -------- |
| `name`   | Project name | No       |

**Options**

| Option                  | Alias | Description   | Required | Default |
| ----------------------- | ----- | ------------- | -------- | ------- |
| `--template <TEMPLATE>` | `-t`  | Template name | No       | -       |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

## generate

Generate files using Tailor configuration.

**Usage**

```
tailor generate [options]
```

**Options**

| Option              | Alias | Description                                                                                             | Required | Default | Env                  |
| ------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | -------------------- |
| `--config <CONFIG>` | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

With `--json`, stdout gets whether the type definitions were written (`typeDefinitions`), the `files` the plugins generated, each with the plugin, its path, and whether it was written, and, when there are any, the `warnings` the command reported.

## deploy

Deploy your application by applying the Tailor configuration.

**Usage**

```
tailor deploy [options]
```

**Options**

| Option                                          | Alias | Description                                                                                                                                                       | Required | Default | Env                               |
| ----------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`                 | `-w`  | Workspace ID                                                                                                                                                      | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                           | `-p`  | Workspace profile                                                                                                                                                 | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                             | `-c`  | Path to SDK config file (default: the nearest tailor.config.ts in the current or a parent directory). Use comma-separated paths to deploy multiple apps together. | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--yes`                                         | `-y`  | Skip confirmation prompts                                                                                                                                         | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>`       | -     | How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)                                                                     | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |
| `--create-workspace`                            | -     | Create a workspace when the account has none                                                                                                                      | No       | -       | -                                 |
| `--workspace-name <WORKSPACE_NAME>`             | -     | Name for a workspace created during deploy                                                                                                                        | No       | -       | -                                 |
| `--workspace-region <WORKSPACE_REGION>`         | -     | Region for a workspace created during deploy                                                                                                                      | No       | -       | -                                 |
| `--organization-id <ORGANIZATION_ID>`           | -     | Organization ID for a workspace created during deploy                                                                                                             | No       | -       | `TAILOR_PLATFORM_ORGANIZATION_ID` |
| `--folder-id <FOLDER_ID>`                       | -     | Folder ID for a workspace created during deploy                                                                                                                   | No       | -       | `TAILOR_PLATFORM_FOLDER_ID`       |
| `--dry-run`                                     | `-d`  | Run the command without making any changes                                                                                                                        | No       | -       | -                                 |
| `--no-schema-check`                             | -     | Skip schema diff check against migration snapshots (beta)                                                                                                         | No       | -       | -                                 |
| `--migration-skip-steps <MIGRATION_SKIP_STEPS>` | -     | Skip steps of a partially applied multi-step migration that already succeeded, as comma-separated namespace/step entries (beta)                                   | No       | -       | -                                 |
| `--no-validate`                                 | -     | Skip client-side validation against platform resource constraints                                                                                                 | No       | -       | -                                 |
| `--no-cache`                                    | -     | Disable bundle caching for this run                                                                                                                               | No       | -       | -                                 |
| `--clean-cache`                                 | -     | Clean the bundle cache before building                                                                                                                            | No       | -       | -                                 |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Every workspace belongs to an organization; when none is given or set as a default, interactive runs ask for one and non-interactive runs fail. Workspace creation uses the selected user's default organization and folder set by `user update` when neither location is given and TAILOR_PLATFORM_TOKEN is not set. Giving --organization-id or --folder-id replaces both defaults. TAILOR_PLATFORM_ORGANIZATION_ID and TAILOR_PLATFORM_FOLDER_ID, including values loaded by --env-file, also replace the defaults; command-line options take precedence, and an empty value of either variable is ignored. With --create-workspace, an existing workspace must match the resolved name, region, organization, and folder to be reused.

**JSON result:**

After a successful `tailor deploy --json`, stdout includes `status: "applied"`,
`summary`, `workspaceId`, the applied `changes` (in the form a dry run lists them, described under
**JSON Output** below), and `applications` in config order. Each entry includes
the config's `name`, `configPath`, and, when configured, `id`, plus `aiGateways`
and `staticWebsites` keyed by site name. Endpoint `url` and `domain` are included
when a Platform Application with that name exists. If Auth is configured, `auth`
includes its `namespace` and `oauth2Clients` with each client's `name` and public `clientId`.
Client secrets are excluded. These fields are returned even when no deploy plugin
is registered or no resources changed. For a [workspace config](../workspace.md) (Beta),
`applications` has one entry per `apps` entry, each with the workspace config as its
`configPath` and no `id`.

Plugins that return outputs add entries under `deployedHooks`. For example, the
frontend plugin provides upload results in `deployedHooks[].outputs.frontends`.

When the deploy applied TailorDB migrations with maintenance mode enabled, `tailordbMaintenance` has one entry per
application whose migrations ran: its `application` name, `namespaces`, `maintenanceMs` (how
long their tables were in maintenance mode, equal to the sum of `phases`), `phases` in milliseconds
(`restrict`, `preMigration`, `jobSetup`, `waitingToStart`, `running`, `waitingOrRunning`,
`jobCleanup`, `postMigration`, `remainingDeploy`, `restore`), and `migrations` with each script's `namespace`,
`migrationNumber`, `startObserved`, `waitingToStartMs`, `runningMs`, and `waitingOrRunningMs`. See
[Time spent in maintenance mode](../services/tailordb/migration-operations.md#time-spent-in-maintenance-mode).

```sh
tailor deploy --json > deploy-result.json
jq '.applications[] | {name, url, staticWebsites, auth}' deploy-result.json
```

After a successful apply, stdout is exactly one line: the JSON object. A dry-run writes its
plan as one JSON object. Progress and diagnostics go to stderr, so the output can be captured
as it is, for example
`result=$(tailor deploy --json)`. A failed deploy exits non-zero and writes its error as
JSON to stderr, leaving stdout empty. A deploy plugin that writes to stdout itself makes
the output unparseable; plugins report through `ctx.logger` and run commands through `ctx.exec`.

Dry-run and build-only deployments do not return deployed application information.
If resources were applied but loading the JSON result fails, the command reports
`DEPLOY_RESULT_LOAD_FAILED`; fix the error and run `tailor deploy` again.

`deploy()` from `@tailor-platform/sdk/cli` returns the object that `--json` prints: the apply
result, including `applications` with or without JSON output, or the dry-run plan with
`status: "dryRun"`. A build-only run returns `status: "buildOnly"` with the function bundles. Each
of them lists in `warnings` what the deploy warned about, such as a config whose type definitions it
could not generate (`typeDefinitionsFailed`), with each `type` described in
[Warning Types](error-codes.md#warning-types); for a deploy that fails,
`errorToJson(error).error.context.warnings` lists them.
It prints neither its plan nor its progress, though diagnostics such as warnings, errors, and what
plugins' `onDeployed` hooks log still reach stderr; pass `onProgress` to follow its steps. When
the plan needs a confirmation (see Confirmation below), `deploy()` calls `confirm` with the plan
and applies it only if `confirm` returns true. Without `confirm` or the deprecated `yes: true`, it
stops with `DEPLOY_CONFIRMATION_REQUIRED` before applying the changes that need confirmation, and
lists them in `context.confirmations`. Where `tailor deploy` asks whether an app directory moved,
`deploy()` calls `confirmAppIdMove` (Beta), and without it stops with `APP_ID_NOT_RECORDED`. It never
asks which workspace to deploy to or whether to create one: where `tailor deploy` would ask at a
terminal, it stops with the error `tailor deploy` gives outside one, such as
`WORKSPACE_SELECTION_REQUIRED` (pass `workspaceId`).
Pass `signal` to stop the deploy at its next step, or at once while it waits or, before its first
change, while it reads from the Platform: when it aborts while the deploy runs, `onProgress` gets an
`abortReceived` event, and the deploy rejects with the signal's reason, or, when it aborts after the
last step, such as during the last `onDeployed` hook, returns its result. A TailorDB
migration run it was waiting for goes on: the next deploy stops until the run is settled, or, for a
`migrate.ts` that exports two or more `steps`, waits for the run and finishes the migration if it
succeeds. When
the reason is an `Error`, its `errorToJson(reason).error.context.warnings` then lists a
`deployAborted` warning with what to do next.

**Build Only:**

Set `TAILOR_DEPLOY_BUILD_ONLY=true` to check that the functions bundle, without logging in or selecting
a workspace:

```bash
TAILOR_DEPLOY_BUILD_ONLY=true tailor deploy
```

`deploy` then loads the configuration and the definition files it names, writes `tailor.d.ts` and
the tables, resolvers, and executors that plugins generate, bundles the functions, and exits without
changing a workspace. Run `tailor generate` first when the functions import other generated files,
such as Kysely types. The command exits non-zero when a definition is invalid or a function cannot
be bundled. It does not plan or validate the deploy, does not bundle or check migration scripts or the
executor callbacks outside `body`, such as `condition`, and does not run deploy plugins, and references
to static website URLs stay unresolved in the bundles.

`true`, `t`, `yes`, `y`, `on`, and `1` turn it on, in any letter case. With any other value,
`deploy` deploys.

**Workspace Selection:**

After validating the configuration file, `deploy` resolves a workspace before bundling the
application. Explicit configuration takes precedence in this order: `--workspace-id`,
`TAILOR_PLATFORM_WORKSPACE_ID`, and the selected profile. A `--profile` for another workspace than the
variable names stops the deploy unless `--workspace-id` is passed (see
[Workspace ID Priority](../cli-reference.md#workspace-id-priority)). When none of the three names one, `deploy` reuses the workspace
previously selected for that configuration from project-local state. Each config file keeps an
independent selection, including when multiple configs share a directory. An explicit workspace also
updates this selection. Saved selections are verified against the workspaces currently visible to
the authenticated user before reuse, and `deploy` warns when it uses one. When nothing names the
workspace explicitly, `deploy` loads the configuration file with the ID of the saved selection, if
there is one, and loads it again when it resolves another workspace, so that the config can
[choose values by workspace](../multi-environment.md#choosing-values-by-workspace).

When the project has no saved selection, `deploy` discovers the account's workspaces:

- One or more workspaces open a selection prompt in an interactive terminal, with an option to
  create a new workspace. In non-interactive or JSON mode, pass `--workspace-id` instead, even
  when only one workspace exists.
- No workspaces open a guided creation flow in an interactive terminal. The flow asks for a name,
  fetches the available regions from the Platform, and confirms before creating anything. After
  creation, the output shows how to reuse the workspace with `--workspace-id` or
  `TAILOR_PLATFORM_WORKSPACE_ID` from CI or another machine.

In CI and other non-interactive environments, workspace creation must be explicit:

```bash
tailor deploy \
  --create-workspace \
  --workspace-name example-workspace \
  --workspace-region us-west
```

`--create-workspace` only creates when the account has no workspace. If the existing workspace
matches the requested name, region, organization, and folder, `deploy` reuses it so the same command
is safe to rerun. If multiple workspaces exist, the flag never creates another one or guesses which
workspace to use. `--yes` accepts the deployment confirmations described under Confirmation below
but does not authorize workspace creation.

If a saved workspace has been deleted or is no longer accessible, interactive terminals return to
workspace selection. Non-interactive environments stop with `WORKSPACE_CONTEXT_STALE` instead of
silently switching to another workspace. Automatically selected targets are printed with their
region, organization, and workspace ID.

`--dry-run` never creates a workspace or writes project context. When an account has no workspace,
create one explicitly before requesting a deployment plan.

**Config File Modification:**

On the first local run, `deploy` assigns your application a stable id (a UUID) so the SDK can recognize ownership across renames. Projects that use `tailor setup` get it recorded in `.github/tailor.lock` under `appIds`; other projects get an `id: "<uuid>"` field written into the `defineConfig({...})` call in `tailor.config.ts`. Commit the file that received the id. See [Configuration](../configuration.md#application-settings) for details. A [workspace config](../workspace.md) (Beta) gets no id.

**Multiple Config Deploys:**

To deploy interdependent applications to the same workspace in one run, pass comma-separated config paths:

```bash
tailor deploy --config apps/buyer/tailor.config.ts,apps/supplier/tailor.config.ts
```

When multiple configs are provided, `deploy` creates or updates all configured services first, then updates the applications. This lets one application reference resources owned by another config with `external: true` during the same deploy.

A [workspace config](../workspace.md) (Beta) declares the services and applications of the whole workspace in one file, so it needs no other configs. It cannot be combined with them: `--config` with a workspace config and other configs stops with `DEPLOY_WORKSPACE_CONFIG_WITH_OTHERS`.

Names that identify a resource across the whole workspace, such as application, executor, workflow, and static website names and service namespaces, must be unique across all configs in one deploy. Otherwise, `deploy` fails before planning any changes and lists every duplicate with the config files that define it.

Each config's `files` patterns (see [Service Configuration](../configuration.md#service-configuration)) resolve relative to that config's own directory, not the directory you ran `deploy` from. For example, `apps/buyer/tailor.config.ts` declaring `files: ["db/**/*.ts"]` loads files from `apps/buyer/db/`, independent of where `apps/supplier/tailor.config.ts`'s patterns resolve. If a config's relative patterns match nothing under its own directory, the SDK falls back to the invocation directory and logs a warning (see [Service Configuration](../configuration.md#service-configuration) for details).

**Resources Still in Use:**

`deploy` and `remove` stop with `SERVICE_IN_USE` before changing anything when they would delete a resource that is still in use, including by the application whose config deletes it, and list each use. These uses are checked:

- A TailorDB namespace, resolver namespace, IdP, or Auth service that an application references as `external`
- The `idProvider` that an application authenticates with through an Auth service it references as `external`
- An Auth service that an AI gateway sets as its `authNamespace`
- A machine user that an executor or resolver uses as its `invoker`
- A TailorDB table, resolver, IdP, Auth service, or workflow that an executor's trigger names, and a workflow that an executor starts
- An application that an executor's `graphql` operation targets: the one its `appName` names, or the executor's own application without `appName`
- A Secret Manager secret that a `webhook` operation's `headers` name, that an Auth service's OIDC `idProvider` names as `clientSecret` or its SCIM config names as `bearerSecret`, or that an [OTLP exporter](https://docs.tailor.tech/guides/opentelemetry) authenticates with, including each secret of a vault the run deletes
- An IdP client that an Auth service's `idProvider` names with `idp.provider()`, or whose secret, which `deploy` stores in the vault `idp-<namespace>-<client>`, is in use like a Secret Manager secret above
- A TailorDB table that an Auth service's `userProfile` or SCIM resource names

An application in the `deploy` counts by what the `deploy` writes for it, and any other application by what the workspace has. A disabled executor or OTLP exporter counts too. The `invoker` passed to `workflow.start()` and the secrets and applications that function code reads or queries are not checked. Neither is the machine user that an Auth service's `scim.machineUserName` or `hooks.beforeLogin.invoker` names, but `deploy` stops with `AUTH_MACHINE_USER_NOT_FOUND` unless the same `defineAuth` lists it in `machineUsers`, so it is never deleted while that Auth service names it. For `deploy`, keep the resource in the config that defines it, or deploy the applications that use it so that they stop using it, first or in the same `deploy`. An application that references an Auth service as `external` switches to a renamed `idProvider` only in a `deploy` that also includes the config defining that Auth service, so deploy them together or keep the `idProvider` name. When an executor still targets its own application and its config no longer defines or references a TailorDB namespace, resolver namespace, IdP, or Auth service, add one of them back to that config or remove that executor from it. For `remove`, first remove those applications or deploy them so that they stop using it. An OTLP exporter, or an executor, resolver, AI gateway, or Auth service listed without an application, is not deployed by the SDK, so change or delete it outside the SDK. When what uses the resource has the `sdk-keep` label, described below, label the resource too or, when the run also deletes the service or vault that contains it, label that instead.

**Resources Managed Outside the Config:**

Inside a service or vault that it manages, `deploy` deletes the resources the config does not have, even when another tool created them, such as a secret in a declared vault or an OAuth2 client of a declared Auth service. In a TailorDB namespace with migrations (Beta), a table that the migration history does not have stops the deploy with `MIGRATION_REMOTE_DRIFT` instead, unless you pass `--no-schema-check`, which lets the deploy delete it after confirmation. `remove` deletes such resources together with the service or vault. To keep one, put the label `sdk-keep: "true"` on it. The tool or plugin that creates the resource adds the label; `deploy` never adds it, and keeps it when it writes its own labels.

- `deploy` and `remove` leave a labelled resource and everything inside it in place, without asking, and list it under `Protected resources`. With `--json`, it is in `kept`.
- When the config declares a labelled resource, or a pending TailorDB migration would add or change a labelled table, `deploy` stops with `PROTECTED_RESOURCE_CONFLICT` before changing anything. `--dry-run` stops the same way, and `--yes` does not approve it. Rename the resource in the config, or remove the label to let the config manage the resource. A declared secret that `deploy` leaves as it is, because its value is missing or it is declared as `{ create: value }`, does not stop the deploy.
- When `deploy` or `remove` would delete something that contains a labelled resource, such as the vault of a labelled secret, it stops with `PROTECTED_RESOURCE_PARENT_DELETED` before changing anything. For `deploy`, you can keep the containing resource in the config. Otherwise, label the containing resource too, or first delete the labelled resource or remove its label.
- When `remove` keeps a resource, also label everything the resource uses, or the service or vault that contains it: `remove` deletes the rest. For some uses, such as a table that an Auth service or an executor's trigger names, it stops with `SERVICE_IN_USE` and names what is in use. It does not stop for what function code uses. For an Auth service, label the TailorDB namespace whose tables it uses, the IdP of an `idProvider` from `idp.provider()`, the vault of a secret that an OIDC `idProvider` or a SCIM bearer authorization names, each of its `connections`, and each static website that the `redirectURIs` of its OAuth2 clients refer to. For an application, AI gateway, or IdP, label each static website that its `cors` or `allowedReturnOrigins` refers to, and for a workflow, each execution policy that its jobs use.
- A labelled table that the migration history does not have (Beta) is not schema drift. `tailor tailordb migration sync` and `resolve` leave it in place too, and stop with the same errors, also when the TailorDB namespace itself has the label.

To add the label, name the resource by its TRN. `SetMetadata` replaces all labels of the resource, so read them first and send them again together with `sdk-keep`. For example, for the function of an executor that the SDK deployed:

```bash
tailor api GetMetadata -b '{"trn":"trn:v1:workspace:<workspace-id>:function_registry:executor--notify"}'
# {"metadata":{"labels":{"sdk-app-id":"app-<app-id>","sdk-name":"shop","sdk-version":"v2-59-0"}}}
tailor api SetMetadata -b '{"trn":"trn:v1:workspace:<workspace-id>:function_registry:executor--notify","labels":{"sdk-app-id":"app-<app-id>","sdk-name":"shop","sdk-version":"v2-59-0","sdk-keep":"true"}}'
```

Without the labels that `GetMetadata` returned, a resource that the SDK deployed outside a service or vault, or a service or vault itself, no longer belongs to its application, so `deploy` and `remove` do not list it under `Protected resources`. A TailorDB namespace with migrations (Beta) also loses its migration checkpoint. A resource that another tool created may have no labels; then send only `sdk-keep`.

| Resource                         | TRN after `trn:v1:workspace:<workspace-id>:`       |
| -------------------------------- | -------------------------------------------------- |
| Application                      | `application:<application>`                        |
| Secret Manager vault             | `vault:<vault>`                                    |
| Secret Manager secret            | `vault:<vault>:secret:<secret>`                    |
| Auth service                     | `auth:<auth>`                                      |
| Auth connection                  | `auth_connection:<connection>`                     |
| Auth IdP config                  | `auth:<auth>:idp_config:<idp-config>`              |
| Auth user profile config         | `auth:<auth>:user_profile`                         |
| Auth hook                        | `auth:<auth>:hook:before_login`                    |
| Auth SCIM config                 | `auth:<auth>:scim_config`                          |
| Auth SCIM resource               | `auth:<auth>:scim_resource:<scim-resource>`        |
| OAuth2 client                    | `auth:<auth>:oauth2_client:<client>`               |
| Machine user                     | `auth:<auth>:machine_user:<machine-user>`          |
| IdP                              | `idp:<idp>`                                        |
| IdP client                       | `idp:<idp>:client:<client>`                        |
| TailorDB namespace               | `tailordb:<namespace>`                             |
| TailorDB table                   | `tailordb:<namespace>:type:<table>`                |
| TailorDB GraphQL permission      | `tailordb:<namespace>:type:<table>:gql_permission` |
| TailorDB replication             | `tailordb_replication:<replication>`               |
| TailorDB replication destination | `tailordb_replication_destination:<destination>`   |
| Resolver namespace               | `pipeline:<namespace>`                             |
| Resolver                         | `pipeline:<namespace>:resolver:<resolver>`         |
| Executor                         | `executor:<executor>`                              |
| Workflow                         | `workflow:<workflow>`                              |
| Workflow job                     | `workflow_job_function:<job>`                      |
| Workflow execution policy        | `workflow_job_function_execution_policy:<policy>`  |
| Function                         | `function_registry:<function>`                     |
| Static website                   | `staticwebsite:<website>`                          |
| Static website custom domain     | `staticwebsite:<website>:custom_domain:<domain>`   |
| AI gateway                       | `aigateway:<ai-gateway>`                           |

A resource can be labelled only once it exists, and `deploy` reads the labels while planning, so add the label right after creating the resource and before the next deploy. The label protects only the resource it is on and what is inside it. Commands that delete one named resource, a whole workspace, or the records of a table, such as `tailor secret delete`, `tailor workspace delete`, and `tailor tailordb truncate`, do not check the label.

Keeping an Auth service does not keep its `connections`. Label each connection too, or `remove` deletes it, and so does a `deploy` whose config no longer has it.

Keeping a resource does not keep the functions it runs. When you label something that the SDK deployed, also label its functions, or `deploy` and `remove` delete them and the resource stops working. `tailor function list` lists the functions, which are named as follows:

- `resolver--<namespace>--<resolver>` for a resolver, also one in a labelled resolver namespace
- `executor--<executor>` for an executor
- `workflow--<job>` for each job of a workflow. The job needs no label of its own while the workflow is kept.
- `auth-hook--<auth>--before-login` for an Auth service with a `beforeLogin` hook

**Migration Handling (Beta):**

When migrations are configured (`db.<namespace>.migration` in config), the `deploy` command:

1. Checks the migration files and the migration state of each namespace (see Schema Check below) three times: while planning, so `--dry-run` reports a failure too; before it applies anything for any config; and again when it applies each config's TailorDB changes. If the migration files, a checkpoint reset, or the tables to delete changed after planning, the deploy stops with `DEPLOY_PLAN_STALE`.
2. When a migration is pending, reads the current code of each function it updates, to put it back if a migration fails. Then uploads the code of new and changed functions.
3. Resets the checkpoints that the plan showed would be reset to `0000` after a re-baseline, clears an in-progress record that an earlier deploy left on a migration it had already committed, and deletes the tables that a committed migration removed but an earlier deploy did not delete.
4. Applies the changes of namespaces without pending migrations, except deletions. This also takes their tables out of a maintenance mode that an interrupted deploy left.
5. Puts every namespace with pending migrations into maintenance mode, unless `maintenanceMode` is `false`.
6. Runs the pending migrations one namespace at a time, in alphabetical order of the namespace names, and in number order within a namespace. Each migration applies its pre-migration schema, runs its `migrate.ts`, applies its post-migration schema, advances the checkpoint, and then deletes the tables and GraphQL permissions it removed.
7. With `--no-schema-check`, applies the local table definitions that the pending migrations do not include (see [Schema verification](../services/tailordb/migration-operations.md#schema-verification)).
8. Takes the tables out of maintenance mode, or with `maintenanceMode: "deploy"`, leaves that to the end of the deploy.
9. Deletes the remaining tables and GraphQL permissions that are no longer in the config.

See [Automatic Migration Execution](../services/tailordb/migration-operations.md#automatic-migration-execution) for details on automatic migration execution, and [Several configs in one deploy](../services/tailordb/migration-operations.md#several-configs-in-one-deploy) for the state a failed migration leaves the other configs in.

**Concurrent Deploys:**

Only one run changes a workspace at a time. `deploy` takes the [deploy lock](./workspace.md#deploy-lock) of the workspace before it builds anything, keeps it while it waits for your confirmation, and releases it when it ends. While another run holds the lock, also for another application or from another machine, `deploy` stops with `DEPLOY_LOCK_HELD` before it changes anything and tells who holds the lock. To wait for that run instead, pass `--lock-wait-timeout` or set `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT`:

```bash
tailor deploy --lock-wait-timeout 5m
```

The script of a TailorDB migration that an earlier run started may still be running after that run ended (Beta). A `deploy` that continues a [multi-step migration](../services/tailordb/migration.md#splitting-a-migration-into-steps) waits for it, however long it takes, and stops if it fails or is canceled, after rolling the migration back when `migrate.ts` exports `onFailure = "rollback"`; if you changed the steps, every step runs again after the wait. Any other `deploy` waits as long as `--lock-wait-timeout` says and then stops with `MIGRATION_EXECUTION_ACTIVE`.

`--dry-run` and `--build-only` do not take the lock. A dry run that finds another run holding it warns that the plan may be out of date.

**Schema Check:**

By default, `deploy` performs two verification steps:

1. **Local schema check**: Verifies that local schema changes match the migration files. This ensures migrations are properly generated before deployment.
2. **Remote schema check**: Verifies that the remote schema matches the expected state based on migration history. This detects schema drift caused by manual changes or other developers.

If remote schema drift is detected, the deploy will fail with an error showing the differences. This helps prevent applying migrations to an inconsistent state.

Use `--no-schema-check` to skip both verifications (not recommended for production). It does not skip the check that the remote migration checkpoint is in the local migration history: when the deployed checkpoint is ahead of the local migration files or belongs to another migration history, the deploy stops before changing anything. Pull the latest migration files, or move the checkpoint on purpose with `tailor tailordb migration sync`, adding `--force` when the checkpoint belongs to another migration history or has a history label that cannot be read, then deploy again.

**Plan Output:**

Before applying changes, `deploy` shows a preview of the planned resource changes.

- `+` means the resource will be created
- `~` means the resource will be updated
- `-` means the resource will be deleted
- `±` means the resource will be replaced

An update marked `[forced by SDK version]` shows no configuration difference from what is deployed. It is applied again only because resources of this application were last deployed with a different SDK version.

An update marked `[leaves maintenance mode]` (Beta) is a table that an earlier deploy may have left in [maintenance mode](../services/tailordb/migration-operations.md#maintenance-mode). It differs from the config only in the settings that maintenance mode overrides: GraphQL `create`, `update`, and `delete`, bulk upsert, and record events. The deploy sets them to the configured values. A table whose configuration you changed only in these settings gets the same mark.

After the detailed list, a summary line is printed:

```text
Plan: 5 to create, 3 to update, 1 to delete
```

When some updates are forced by the SDK version, the summary line also shows how many:

```text
Plan: 0 to create, 12 to update (11 forced by SDK version), 0 to delete
```

When some resources are left as they are and only the labels the SDK sets on them are rewritten, the summary line also shows how many:

```text
Plan: 0 to create, 0 to update, 0 to delete, 2 to refresh labels
```

Use `--dry-run` to preview the plan without applying anything. In dry-run mode the plan is written to **stdout**, so it can be captured in CI without `2>&1`:

```bash
tailor deploy --dry-run > plan.txt
```

In apply mode, the plan is printed to stderr so it does not interfere with piped output.

**Confirmation:**

After printing the plan, `deploy` asks for confirmation before applying when the plan includes any of the following:

- TailorDB migration checkpoints that must be reset before deploying (Beta)
- Applications recorded as depending on this deploy that are missing from it
- Resources owned by another application, or tagged with a different application id
- Existing resources that `tailor` does not manage yet
- Deletion of TailorDB tables, TailorDB replications (including a replacement, which rewrites all the replication's tables), static websites, AI gateways, IdPs with all their user accounts, OAuth2 clients (including a client type change), Auth connections, Secret Manager vaults, or Secret Manager secrets
- Deletion of a workflow with executions that have not ended, such as running, waiting, or pending ones, which are deleted with it. Renaming a workflow deletes the one with the old name. The question and the plan of `--dry-run` say how many such executions there are, or that their number is unknown when `deploy` cannot count them; executions that start after the plan is made are not counted
- Deletion of the application of a config that no longer defines or references any TailorDB namespace, resolver namespace, IdP, or Auth service (see [Application Settings](../configuration.md#application-settings))
- For a [workspace config](../workspace.md#deploying) (Beta): resources that `defineConfig()` configs deployed, which the workspace config takes over or deletes, and deletion of an application removed from `apps`

Declining cancels the deploy. When the plan includes none of these, `deploy` applies it without asking.

`--yes` accepts these confirmations without asking. In a non-interactive environment or with `--json`, a deploy that needs one of them fails unless `--yes` is passed. `--dry-run` asks nothing: its plan lists them under `Confirmation required on apply:`, below the changes of the config that needs them (missing dependent applications follow the last config's plan), and its `--json` output lists them in `confirmations`. When neither lists anything, applying the plan asks nothing.

When [`env`](../configuration.md#environment-variables) references the URL of a static website that the same deploy creates, `deploy` first applies static websites and the other resources that cannot reference that URL, then plans the rest again with the real URL and prints that plan as well. It asks again only about what the new plan adds; declining at that point leaves the resources applied first in place.

**JSON Output:**

Pass the global `--json` / `-j` flag to get machine-readable output.

**Dry-run** (`--dry-run --json`): writes a JSON object to stdout on one line:

<!-- deploy-dry-run-json:start (generated by `pnpm docs:update`) -->

```json
{
  "status": "dryRun",
  "summary": {
    "create": 1,
    "update": 3,
    "delete": 1,
    "replace": 0,
    "forcedBySdkVersion": 1,
    "labelRefreshes": 0
  },
  "changes": [
    { "action": "create", "name": "Order", "labels": ["table"], "namespace": "tailordb" },
    { "action": "delete", "name": "Invoice", "labels": ["table"], "namespace": "tailordb" },
    {
      "action": "update",
      "name": "Customer",
      "labels": ["table"],
      "namespace": "tailordb",
      "forcedBySdkVersion": true
    },
    { "action": "update", "name": "tailordb", "labels": ["tailorDB"] },
    { "action": "update", "name": "legacy-site", "labels": ["staticWebsite"] }
  ],
  "warnings": [
    { "type": "unmanaged", "resourceType": "staticwebsite", "name": "legacy-site" },
    { "type": "skippedSecret", "resourceType": "secret.secret", "name": "my-vault/db-password" }
  ],
  "conflicts": [
    { "resourceType": "tailordb.service", "name": "tailordb", "currentOwner": "other-app" }
  ],
  "confirmations": [
    {
      "type": "ownerConflict",
      "resourceType": "tailordb.service",
      "name": "tailordb",
      "currentOwner": "other-app"
    },
    { "type": "unmanaged", "resourceType": "staticwebsite", "name": "legacy-site" },
    {
      "type": "delete",
      "resourceType": "tailordb.type",
      "name": "Invoice",
      "namespace": "tailordb"
    }
  ],
  "notes": []
}
```

<!-- deploy-dry-run-json:end -->

- `status` — `"dryRun"`; an apply prints `"applied"`.
- `summary` — counts of each change type. `forcedBySdkVersion` counts the updates forced by the SDK version, which are also included in `update`. `labelRefreshes` counts the resources that are left as they are while only the labels the SDK sets on them are rewritten, such as a function script's SDK version label after an SDK upgrade; they are not included in `update`. TailorDB tables and resolvers are not counted, although deploy rewrites their labels too.
- `changes` — planned resource changes, each with `action`, `name`, and optional `labels` / `namespace`. An update forced by the SDK version also has `forcedBySdkVersion: true`, and one marked `[leaves maintenance mode]` has `leavesMaintenanceMode: true` (Beta).
- `warnings` — existing resources in the config that `tailor` does not manage yet, which applying takes over (`type: "unmanaged"`), secrets with missing values (`type: "skippedSecret"`), or applications recorded as depending on this deploy but missing from it (`type: "missingDependentApp"`). After them come the other warnings the deploy reported, in the order it reported them, each with a `message` and its facts in `context`, such as an `env` value that looks like a credential (`type: "envValueLooksLikeCredential"`) or a config whose type definitions the deploy could not generate (`type: "typeDefinitionsFailed"`, with the `configPath` and the `error` in the form `--json` prints an error); [Warning Types](error-codes.md#warning-types) lists each type. Unmanaged resources and missing dependent applications require confirmation in apply mode (apply is cancelled if declined); skipped secrets are non-blocking.
  - An `unmanaged` entry has `managedBy: "workspace"` when a [workspace config](../workspace.md) (Beta) manages the resource; deploying the `defineConfig()` config takes it over from the workspace config.
  - A `missingDependentApp` entry names the missing application's `appId`, the `reason` it depends on this deploy, and the resource whose event publishing turns off when applying without it (`resourceType` and `name`, plus `namespace` for a TailorDB table or resolver). An entry about a workflow's jobs rather than the workflow itself has `scope: "jobs"`.
- `conflicts` — resources owned by another application that conflict with the current config. Require confirmation in apply mode; apply is cancelled if declined.
- `takeovers` — present only for a [workspace config](../workspace.md#first-deploy-after-defineconfig) (Beta) that finds resources `defineConfig()` configs deployed: each entry has `resourceType`, `name`, `action` (`"update"` for a resource the workspace config takes over, `"delete"` for one it deletes), and, when known, `currentOwner`, the application that deployed it. Require confirmation in apply mode.
- `kept` — present only when the plan leaves resources in place because of their `sdk-keep` label (see Resources Managed Outside the Config above): each entry has `resourceType`, `name`, and, for a resource inside a namespace, `namespace`.
- `inProgressMigrations` (Beta) — present only when an earlier deploy left a [multi-step migration](../services/tailordb/migration.md#editing-steps-of-a-migration-in-progress) in progress. Each entry has `namespace`, `migrationNumber`, `nextDeploy`, and `message`, plus `suggestion` when there is something to do. `nextDeploy` is `"resume"`, `"rerun"` (every step runs again), `"wait"` (the deploy takes the earlier run's result, after waiting for it when it is still running), or `"unknown"` (the earlier run could not be read). `"resume"` comes with `completedSteps`, the step it `resumesAt` unless every step completed, and the `error` that step failed with. `"rerun"` comes with `completedSteps`, the `rerunSteps` among them, and, unless `rerunSteps` is empty, `migrationSkipSteps`, the steps to pass to `--migration-skip-steps` as `<namespace>/<step>` entries to keep `rerunSteps` from running again. It has only `completedSteps` while the earlier run is still running, because more steps can complete, and when the result of a completed step could not be read, because that step is missing from the list. When no earlier run is available, it has none of the three.
- `confirmations` — everything applying this plan asks to confirm (see Confirmation above); empty when it asks nothing. Each entry has `type`, `resourceType`, and `name`, and one that deletes a workflow with executions that have not ended also has their number as `openExecutions`, or `"unknown"` when they could not be counted, which a `workflowExecutionsNotCounted` warning explains:
  - `migrationCheckpointReset` (Beta) — `name` is the TailorDB namespace whose migration checkpoint is reset from migration `from` to `to`.
  - `missingDependentApp` — the same fields as its entry in `warnings`.
  - `ownerConflict` — the same fields as its entry in `conflicts`.
  - `unmanaged` — the same fields as its entry in `warnings`.
  - `takeover` (Beta) — the same fields as its entry in `takeovers`, plus `openExecutions` as above.
  - `delete` and `replace` — a deletion, or a deletion followed by a create, from the Confirmation list, plus `namespace` for a resource inside one, such as a TailorDB table. A resource that a `takeover` entry deletes is not listed again, but each resource inside it whose deletion needs confirmation is, as a `delete` entry.
- `resourceType` in `warnings`, `conflicts`, `confirmations`, and `kept` is a stable identifier of the resource kind, such as `executor`, `tailordb.service`, or `secret.secret`. The human-readable plan shows a display name instead.

**Apply** (`--json`): writes a JSON object to stdout. For the plan above, which needs confirmation, `tailor deploy --json --yes` prints the object below on one line:

<!-- deploy-apply-json:start (generated by `pnpm docs:update`) -->

```json
{
  "summary": {
    "create": 1,
    "update": 3,
    "delete": 1,
    "replace": 0,
    "forcedBySdkVersion": 1,
    "labelRefreshes": 0
  },
  "status": "applied",
  "workspaceId": "550e8400-e29b-41d4-a716-446655440000",
  "changes": [
    { "action": "create", "name": "Order", "labels": ["table"], "namespace": "tailordb" },
    { "action": "delete", "name": "Invoice", "labels": ["table"], "namespace": "tailordb" },
    {
      "action": "update",
      "name": "Customer",
      "labels": ["table"],
      "namespace": "tailordb",
      "forcedBySdkVersion": true
    },
    { "action": "update", "name": "tailordb", "labels": ["tailorDB"] },
    { "action": "update", "name": "legacy-site", "labels": ["staticWebsite"] }
  ],
  "applications": [
    {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "name": "my-app",
      "configPath": "/path/to/my-app/tailor.config.ts",
      "url": "https://my-app.example.com",
      "domain": "my-app.example.com",
      "aiGateways": [],
      "staticWebsites": {
        "legacy-site": { "name": "legacy-site", "url": "https://legacy-site.example.com" }
      }
    }
  ],
  "warnings": [
    { "type": "unmanaged", "resourceType": "staticwebsite", "name": "legacy-site" },
    { "type": "skippedSecret", "resourceType": "secret.secret", "name": "my-vault/db-password" }
  ]
}
```

<!-- deploy-apply-json:end -->

Some deploys also add `tailordbMaintenance` or `deployedHooks`, as described under **JSON result** above, `kept`, as in the dry run, or `warnings` and `notes`, described below. Each is left out when it has no entries. A deploy that created its workspace adds `workspaceCreated: true`; one that removed the resources of finished `workflow run` runs adds their count as `reclaimedWorkflowRuns`; and one that generated, kept, or moved app ids adds them as `appIdChanges`, in the order it wrote them, each an `appIdRecorded` (`key`, `id`, and `movedFrom` for an app directory that moved), `appIdInjected` (`configPath` and `id`), or `appIdMovedToLock` (`key`) entry.

After applying, `deploy` records its SDK version on the workspace as the `sdk-version` label, keeping the workspace's other labels.

`notes` lists the custom domains that produced no change, each with `type` (`"transfer-pending"` or `"transfer-completed"`), `resourceType` (`"staticwebsite.custom_domain_transfer"`), `name` (the domain), and a `message` saying why; the dry run lists them in `notes` too.

`warnings` lists the plan's warnings (`unmanaged`, `skippedSecret`, and `missingDependentApp`, as in the dry run) first, then the other warnings the deploy reported, in the order it reported them, such as the labels it could not write and those TailorDB migration runs raised. The deploy still succeeds, and `tailor deploy` also prints each of them:

- `{ "type": "workspaceSdkVersionNotRecorded", "message": "<message>", "suggestion": "<what to do>", "context": { "workspaceId": "<id>", "error": "<error>" }, "details": "<error>" }` — the workspace's `sdk-version` label, for example because the workspace has no room for more labels. `context.error` holds the error, and so does `details`, which is deprecated and removed in v3. `suggestion` is left out when there is nothing to do.
- `{ "type": "onAppLabelsDropped", "message": "<message>", "suggestion": "<what to do>", "context": { "resourceType": "<type>", "name": "<name>", "applications": ["<app>"] } }` (Beta) — with a `defineWorkspace()` or `defineApp()` config, the labels naming the `context.applications` that use the resource identified by `context.resourceType` and `context.name`, because that resource has no room for more labels.
- `{ "type": "migrationRecordEventsNotPublished", "message": "<message>", "suggestion": "<what to do>", "context": { "namespace": "<namespace>", "tables": ["<table>"] } }` (Beta) — the `context.tables` publish record events, but not for the rows that resolvers, executors, or workflows create, update, or delete while `context.namespace` is in [maintenance mode](../services/tailordb/migration-operations.md#maintenance-mode) for its pending migrations.
- `{ "type": "migrationNotice", "message": "<message>", "suggestion": "<what to do>", "context": { "namespace": "<namespace>", "migrationNumber": <number> } }` (Beta) — a warning about a TailorDB migration's run, such as running a migration's steps again because its earlier run is no longer available or its steps changed. A deploy that runs steps again reports it with the plan and again when the run starts. `suggestion` is left out when there is nothing to do.

When the deploy then fails, such as when an `onDeployed` hook fails, the error's `context.warnings` lists the warnings it reported before failing; the plan's `unmanaged`, `skippedSecret`, and `missingDependentApp` warnings are not among them.

When the workspace or a resource has no room for more labels, remove labels that `tailor` does not set from it to make room.

For a [workspace config](../workspace.md#deploying) (Beta), `warnings` lists the resources whose `sdk-on-app-*` labels did not all fit in the Platform's label limit, as `onAppLabelsDropped` warnings whose `context.applications` names the applications whose labels were left off. When a resource other than an application holds too many labels even without its `sdk-on-app-*` labels, `deploy` fails with `METADATA_LABEL_LIMIT_EXCEEDED`; remove labels that `tailor` does not set from the resource. A `defineApp()` config stops with `DEPLOY_OTHER_CONFIG_RESOURCES` before applying anything when the workspace holds resources of another config (see [Workspace Configuration](../workspace.md#single-application-projects-defineapp)).

## remove

Remove all resources managed by the application from the workspace.

**Usage**

```
tailor remove [options]
```

**Options**

| Option                                    | Alias | Description                                                                                             | Required | Default | Env                               |
| ----------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                                               | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)           | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

With `--json`, stdout gets whether anything was removed (`changed`), the `workspaceId`, the `application`, whether the removal is `complete`, and the `removed` resources, each with its `resourceType`, `name`, and, for a resource inside a namespace such as a TailorDB table, `namespace`. When there are any, it also gets the resources left in place because of their `sdk-keep` label (`kept`, in the same form as `removed`; see Resources Managed Outside the Config under [deploy](./application.md#deploy)), which do not make `complete` false, and the `warnings` the command reported.

A [workspace config](../workspace.md#commands) (Beta) is rejected with `CONFIG_KIND_UNSUPPORTED`. To remove an application or service, remove it from the config and run `tailor deploy`; to remove everything, run `tailor workspace delete`.

## show

Show information about the deployed application.

**Usage**

```
tailor show [options]
```

**Options**

| Option                          | Alias | Description                                                                                                            | Required | Default | Env                            |
| ------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                                           | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                                      | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--app <APP>`                   | -     | Application of the config (default: the only application the config defines; with several, every deployed application) | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

For a [workspace config](../workspace.md#commands) (Beta) with several applications, `show` without `--app` prints the workspace once and each deployed application under `applications`, and warns about each application that is not deployed yet.

## open

Open Tailor Platform Console.

**Usage**

```
tailor open [options]
```

**Options**

| Option                          | Alias | Description                                                                                                                       | Required | Default | Env                            |
| ------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                                                      | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                                                 | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                           | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--app <APP>`                   | -     | Application of the config (default: the only application the config defines; with several, the application list of the workspace) | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

## api

Call Tailor Platform API endpoints directly.

**Usage**

```
tailor api [options] [command] <endpoint>
```

**Arguments**

| Argument   | Description                                                                                  | Required |
| ---------- | -------------------------------------------------------------------------------------------- | -------- |
| `endpoint` | API endpoint to call (e.g., 'GetApplication' or 'tailor.v1.OperatorService/GetApplication'). | Yes      |

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--body <BODY>`                 | `-b`  | Request body as JSON.                                                                                   | No       | `"{}"`  | -                              |
| `--field <FIELD>`               | `-f`  | Set a body field as `key=value` (repeatable; dotted keys nest). Overrides --body.                       | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                       | Description                                                  |
| ----------------------------- | ------------------------------------------------------------ |
| [`api list`](#api-list)       | List all invocable OperatorService methods.                  |
| [`api inspect`](#api-inspect) | Print the input message tree of an OperatorService endpoint. |

**Examples**

**Call an endpoint; workspaceId is auto-injected.**

```bash
$ tailor api GetApplication -b '{"applicationName":"app-1"}'
```

**Same as above, using --field instead of --body.**

```bash
$ tailor api GetApplication -f applicationName=app-1
```

**List all invocable OperatorService methods.**

```bash
$ tailor api list
```

**Show the input message tree for an endpoint.**

```bash
$ tailor api inspect GetApplication
```

**Notes**

Use `tailor api list` to enumerate invocable methods and `tailor api inspect <endpoint>` to print an endpoint's input message tree (combine with `--json` for machine-readable output).

The request body is inferred from the target endpoint's request schema, and commonly required fields are auto-injected so they can be omitted from `--body`:

- `workspaceId` — resolved from `-w` / `TAILOR_PLATFORM_WORKSPACE_ID` / the selected profile.
- `namespaceName` — resolved from `tailor.config.ts` based on the endpoint's service:
  - Auth / UserProfile endpoints use `auth.name`.
  - IdP / TailorDB / Pipeline endpoints use the sole configured namespace when exactly one is defined.

Values already present in `--body` are never overridden. If no workspace is selected, or no namespace can be resolved (e.g. no config found), the field is left out and the server-side validation error takes precedence. A workspace selection that cannot be used, such as a profile that does not exist, stops the command.

Use `--field key=value` (repeatable) to set request body fields without writing JSON. Dotted keys (e.g. `application.name=foo`) build nested objects. `--field` overrides matching fields in `--body` and tab-completes from the endpoint's request schema.

### api inspect

Print the input message tree of an OperatorService endpoint.

**Usage**

```
tailor api inspect <endpoint>
```

**Arguments**

| Argument   | Description                                                                                     | Required |
| ---------- | ----------------------------------------------------------------------------------------------- | -------- |
| `endpoint` | API endpoint to inspect (e.g., 'GetApplication' or 'tailor.v1.OperatorService/GetApplication'). | Yes      |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**Show fields of GetApplicationRequest.**

```bash
$ tailor api inspect GetApplication
```

**Inspect a deeply nested input with `(oneof config)` annotations.**

```bash
$ tailor api inspect CreateExecutorExecutor
```

**Notes**

Combine with the global `--json` flag for a machine-readable descriptor. Recursive type references and `oneof` membership are annotated. Use `tailor api list` to discover endpoint names.

### api list

List all invocable OperatorService methods.

**Usage**

```
tailor api list
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Only single-request (non-streaming) methods are listed, because the CLI issues a single JSON request and reads one JSON response.
