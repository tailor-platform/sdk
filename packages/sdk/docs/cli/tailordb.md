---
description: "Truncate TailorDB table data and generate, test, validate, and apply TailorDB schema migrations with the tailor CLI."
---

# TailorDB Commands

Commands for managing TailorDB tables, data, and schema migrations.

## tailordb

Manage TailorDB tables and data.

**Usage**

```
tailor tailordb <command>
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                         | Description                                                       |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| [`tailordb truncate`](#tailordb-truncate)       | Truncate (delete all records from) TailorDB tables.               |
| [`tailordb migration`](#tailordb-migration)     | Manage TailorDB schema migrations (beta).                         |
| [`tailordb replication`](#tailordb-replication) | Inspect and repair replications of TailorDB tables into BigQuery. |

### tailordb truncate

Truncate (delete all records from) TailorDB tables.

**Usage**

```
tailor tailordb truncate [options] [tables]
```

**Arguments**

| Argument                      | Description             | Required |
| ----------------------------- | ----------------------- | -------- |
| `tables`, `--tables <TABLES>` | Table names to truncate | No       |

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--yes`                         | `-y`  | Skip confirmation prompts                                                                               | No       | `false` | -                              |
| `--all`                         | `-a`  | Truncate all tables in all owned namespaces (excludes external namespaces)                              | No       | `false` | -                              |
| `--namespace <NAMESPACE>`       | `-n`  | Truncate all tables in specified namespace, or with table names, look them up in this namespace only    | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Usage Examples:**

```bash
# Truncate all tables in all namespaces (requires confirmation)
tailor tailordb truncate --all

# Truncate all tables in all namespaces (skip confirmation)
tailor tailordb truncate --all --yes

# Truncate all tables in a specific namespace
tailor tailordb truncate --namespace myNamespace

# Truncate specific tables (namespace is auto-detected)
tailor tailordb truncate User Post Comment

# Truncate specific tables with confirmation skipped
tailor tailordb truncate User Post --yes
```

**Notes:**

- Specify `--all`, `--namespace`, or table names; `--namespace` may also come with table names to look them up in that namespace only
- When truncating specific tables without `--namespace`, the namespace is found from the tables deployed in your config's namespaces; a table name that several namespaces have stops the command with `TAILORDB_TABLE_NAMESPACE_AMBIGUOUS`
- Confirmation prompts vary based on the operation:
  - `--all`: requires typing `truncate all`
  - `--namespace`: requires typing `truncate <namespace-name>`
  - Specific tables: requires typing `yes`
- Use `--yes` flag to skip confirmation prompts (useful for scripts and CI/CD)
- Namespaces declared with `{ external: true }` are skipped by `--all` and rejected with a dedicated error when targeted by `--namespace`. Run truncate from the app that owns the namespace.
- With a [workspace config](../workspace.md#commands) (Beta), `--all` truncates every TailorDB namespace of the workspace, including those no application lists.

### tailordb migration

Manage TailorDB schema migrations (beta).

Note: Migration scripts are automatically executed during `tailor deploy`. See [Automatic Migration Execution](../services/tailordb/migration-operations.md#automatic-migration-execution) for details.

**Usage**

```
tailor tailordb migration <command>
```

**Commands**

| Command                                                           | Description                                                                                                                                                    |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`tailordb migration generate`](#tailordb-migration-generate)     | Generate migration files by detecting schema differences between current local tables and the previous migration snapshot.                                     |
| [`tailordb migration rebaseline`](#tailordb-migration-rebaseline) | Collapse the full migration history into a new 0000 baseline.                                                                                                  |
| [`tailordb migration resolve`](#tailordb-migration-resolve)       | Settle a migration that a failed deploy left partially applied, or whose run a deploy could not confirm.                                                       |
| [`tailordb migration script`](#tailordb-migration-script)         | Add a migration script (migrate.ts) template to an existing migration directory, or record with --no-script that a migration intentionally has none.           |
| [`tailordb migration status`](#tailordb-migration-status)         | Show the current migration status for TailorDB namespaces, including applied and pending migrations.                                                           |
| [`tailordb migration sync`](#tailordb-migration-sync)             | Sync remote TailorDB schema and checkpoint to a local migration snapshot to recover from schema drift or a checkpoint outside the local history.               |
| [`tailordb migration test`](#tailordb-migration-test)             | Test pending migrations with seed fixtures or cloned data in a temporary workspace.                                                                            |
| [`tailordb migration validate`](#tailordb-migration-validate)     | Run the migration and schema-drift checks that 'deploy' runs before changing anything, without deploying, and exit with a non-zero code when issues are found. |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

#### tailordb migration generate

Generate migration files by detecting schema differences between current local tables and the previous migration snapshot.

**Usage**

```
tailor tailordb migration generate [options]
```

**Options**

| Option                                | Alias | Description                                                                                                                                                                                                                                 | Required | Default | Env                  |
| ------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | -------------------- |
| `--yes`                               | `-y`  | Skip confirmation prompts                                                                                                                                                                                                                   | No       | `false` | -                    |
| `--config <CONFIG>`                   | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                                                                                                                     | No       | -       | `TAILOR_CONFIG_PATH` |
| `--name <NAME>`                       | `-n`  | Optional description for the migration                                                                                                                                                                                                      | No       | -       | -                    |
| `--init`                              | -     | Delete existing migrations and start fresh (all namespaces with migrations configured, or only the one given by --namespace)                                                                                                                | No       | `false` | -                    |
| `--data-only`                         | -     | Create a migration with no schema changes whose migration script runs a standalone data transformation                                                                                                                                      | No       | `false` | -                    |
| `--namespace <NAMESPACE>`             | -     | Target TailorDB namespace for --data-only (required if multiple namespaces exist), or the only namespace --init resets                                                                                                                      | No       | -       | -                    |
| `--rename <RENAME>`                   | -     | Record a field, table, or nested member rename instead of remove + add (format: "Table.oldField:newField", "OldTable:NewTable", or "Table.field.oldMember:newMember"; repeatable). Renames require a migration script that copies the data. | No       | -       | -                    |
| `--drop <DROP>`                       | -     | Confirm that a removed field, table, or nested member is a genuine removal, not a rename (format: "Table.field", "Table", or "Table.field.member"; repeatable). Required in non-interactive runs for a removal with rename candidates.      | No       | -       | -                    |
| `--expand-contract <EXPAND_CONTRACT>` | -     | Convert a field type, or a single value into an array, through a temporary field (format: "Table.field"; repeatable). Generates two migrations.                                                                                             | No       | -       | -                    |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

#### tailordb migration rebaseline

Collapse the full migration history into a new 0000 baseline.

**Usage**

```
tailor tailordb migration rebaseline [options]
```

**Options**

| Option                                    | Alias | Description                                                                                             | Required | Default | Env                               |
| ----------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                                               | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)           | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |
| `--namespace <NAMESPACE>`                 | `-n`  | Target TailorDB namespace (required if multiple namespaces exist)                                       | No       | -       | -                                 |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Re-baselining removes migrations after 0000 from the working tree, records a new migration history ID, and resets the connected workspace checkpoint without changing its schema or data. Every environment must already have applied the latest migration before you run this command.

#### tailordb migration resolve

Settle a migration that a failed deploy left partially applied, or whose run a deploy could not confirm.

**Usage**

```
tailor tailordb migration resolve [options]
```

**Options**

| Option                                    | Alias | Description                                                                                             | Required | Default | Env                               |
| ----------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                                               | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)           | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |
| `--rollback`                              | -     | Return the namespace to the schema before the in-progress migration                                     | No       | `false` | -                                 |
| `--complete`                              | -     | Apply the schema of the in-progress migration and mark it as completed                                  | No       | `false` | -                                 |
| `--maintenance`                           | -     | Take the tables out of the maintenance mode a deploy left in place after its migration was committed    | No       | `false` | -                                 |
| `--namespace <NAMESPACE>`                 | `-n`  | Target TailorDB namespace (required if multiple namespaces exist)                                       | No       | -       | -                                 |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Use this after a deploy failed partway through a migration whose `migrate.ts` exports `steps`, or after a deploy could not confirm whether the script of a migration ran (`MIGRATION_OUTCOME_UNKNOWN`). The migration stays in progress: when `maintenanceMode` is on in your config, the tables of its namespace stay in maintenance mode, and the other migration commands that move the checkpoint are refused. A deploy stops before changing anything while a run it could not confirm is not settled.

- `--rollback` sends the schema of the migration before the failed one. The next deploy runs the failed migration again, from its first step for a script that exports `steps`. Data changes the script already made are not undone.
- `--complete` sends the schema of the failed migration itself and records it as completed, without running its `migrate.ts` again. Fix the data first (for example with `tailor query --engine sql`), and make sure no record lacks a value for a field that becomes required or holds an enum value that the migration removes.

For a run that a deploy could not confirm, the command reads how the run ended and shows it before asking for confirmation: use `--complete` when it succeeded, and `--rollback` when it failed, was canceled, or did not start. It refuses while the run is still running, unless `--lock-wait-timeout` lets it wait, and warns when the option you chose does not fit how the run ended.

`--rollback` also settles a migration that no deploy recorded as in progress, but whose pre-migration schema or maintenance mode a deploy left in place, for example because the deploy stopped before recording it. See "Settling a migration that stays in progress" in the TailorDB Migrations guide for when it runs.

`--maintenance` is for a namespace whose checkpoint a deploy committed but whose tables it left in maintenance mode, with no migration in progress. It sends the schema of the checkpoint to restore the tables' settings and removes the maintenance mode record, without moving the checkpoint. It cannot be combined with the other two options, and it refuses when a migration is in progress, when no record names the current checkpoint, when a table the committed migration removes is not deleted yet (a deploy deletes it), when a deploy was interrupted before it recorded the next migration (settle it with `--rollback`), or when a table differs from the checkpoint in more than maintenance mode, printing the difference.

Both `--rollback` and `--complete` take the tables out of maintenance mode after every other change to them has gone through, and remove the in-progress record and the temporary resources of the failed run, so `deploy` and the other migration commands work again. As with `tailordb migration sync`, the local migration history must reproduce the current table definitions. If sending the schema stops partway, run the command again.

#### tailordb migration script

Add a migration script (migrate.ts) template to an existing migration directory, or record with --no-script that a migration intentionally has none.

**Usage**

```
tailor tailordb migration script [options] <number>
```

**Arguments**

| Argument | Description                                           | Required |
| -------- | ----------------------------------------------------- | -------- |
| `number` | Migration number to add a script to (e.g., 0001 or 1) | Yes      |

**Options**

| Option                    | Alias | Description                                                                                             | Required | Default | Env                  |
| ------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | -------------------- |
| `--config <CONFIG>`       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH` |
| `--namespace <NAMESPACE>` | `-n`  | Target TailorDB namespace (required if multiple namespaces exist)                                       | No       | -       | -                    |
| `--no-script`             | -     | Record that this migration intentionally runs without a migration script (requires --reason)            | No       | -       | -                    |
| `--reason <REASON>`       | -     | Reason why no migration script is needed (used with --no-script)                                        | No       | -       | -                    |
| `--with-test`             | -     | Also add the migrate.test.ts and migrate.pglite.test.ts scaffolds                                       | No       | -       | -                    |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

When `migrate.ts` already exists, running the command clears a previously recorded `--no-script` acknowledgment, and `--with-test` adds only the tests that do not exist yet (writing `db.pglite.ts` if it is missing). `migrate.pglite.test.ts` is scaffolded only when `@electric-sql/pglite` is installed in the project.

#### tailordb migration status

Show the current migration status for TailorDB namespaces, including applied and pending migrations.

**Usage**

```
tailor tailordb migration status [options]
```

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--namespace <NAMESPACE>`       | `-n`  | Target TailorDB namespace (shows all namespaces if not specified)                                       | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

For a multi-step migration in progress, the output also says which step the next deploy resumes at, or which completed steps it runs again (`inProgressMigrationSteps` with `--json`).

Local migration files are checked for a valid layout (numbering and required files in each migration directory) and a compatible format version, and deployed migration history IDs must match the local baseline. A namespace still at the checkpoint and migration history ID that the local baseline replaced is reported with the reset to 0000 that the next deploy asks to make once the remote schema matches 0000, and its pending migrations are those after 0000. Invalid or incompatible files, history mismatches, a remote checkpoint ahead of the latest local migration, an in-progress record (even one the checkpoint already passed) at a checkpoint the next deploy would reset, and metadata lookup failures are reported per namespace and make the command exit non-zero; only a not-yet-deployed namespace is treated as having no applied migrations.

#### tailordb migration sync

Sync remote TailorDB schema and checkpoint to a local migration snapshot to recover from schema drift or a checkpoint outside the local history.

**Usage**

```
tailor tailordb migration sync [options] <number>
```

**Arguments**

| Argument | Description                                                                    | Required |
| -------- | ------------------------------------------------------------------------------ | -------- |
| `number` | Migration number to sync to (e.g., 0001 or 1; 0 targets the baseline snapshot) | Yes      |

**Options**

| Option                                    | Alias | Description                                                                                             | Required | Default | Env                               |
| ----------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                                               | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)           | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |
| `--namespace <NAMESPACE>`                 | `-n`  | Target TailorDB namespace (required if multiple namespaces exist)                                       | No       | -       | -                                 |
| `--force`                                 | -     | Proceed even when the namespace records a migration history ID other than the local one                 | No       | `false` | -                                 |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

The command refuses to run when the namespace records a migration history ID other than the local one, or one that cannot be read, unless the namespace has neither a checkpoint nor a history ID yet. `--force` overwrites the tables and that history ID with those of the local history, and still asks for confirmation unless `--yes` is given.

#### tailordb migration test

Test pending migrations with seed fixtures or cloned data in a temporary workspace.

**Usage**

```
tailor tailordb migration test [options]
```

**Options**

| Option                                        | Alias | Description                                                                                                                                                                                                                      | Required | Default  | Env                               |
| --------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`               | `-w`  | Workspace ID                                                                                                                                                                                                                     | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                         | `-p`  | Workspace profile                                                                                                                                                                                                                | No       | -        | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                           | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                                                                                                          | No       | -        | `TAILOR_CONFIG_PATH`              |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>`     | -     | How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)                                                                                                                                    | No       | `"0s"`   | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |
| `--yes`                                       | `-y`  | Acknowledge that a designated target workspace may be overwritten                                                                                                                                                                | No       | `false`  | -                                 |
| `--data <DATA>`                               | -     | Data source for the migration test (seed or clone)                                                                                                                                                                               | No       | `"seed"` | -                                 |
| `--target-workspace-id <TARGET_WORKSPACE_ID>` | -     | Existing throwaway workspace to retain after the test (requires --yes)                                                                                                                                                           | No       | -        | -                                 |
| `--keep`                                      | -     | Keep the automatically created workspace after the test                                                                                                                                                                          | No       | `false`  | -                                 |
| `--organization-id <ORGANIZATION_ID>`         | -     | Organization to create the temporary workspace in, at its root unless --folder-id is given (default: the source workspace's organization and folder). With --target-workspace-id, must match the target's organization           | No       | -        | `TAILOR_PLATFORM_ORGANIZATION_ID` |
| `--folder-id <FOLDER_ID>`                     | -     | Folder to create the temporary workspace in (default: the source workspace's folder). Requires --organization-id when the source workspace is not in an organization. With --target-workspace-id, must match the target's folder | No       | -        | `TAILOR_PLATFORM_FOLDER_ID`       |
| `--assert <ASSERT>`                           | -     | Path to a TypeScript assertion script to run after migrations                                                                                                                                                                    | No       | -        | -                                 |
| `--assert-namespace <ASSERT_NAMESPACE>`       | -     | TailorDB namespace exposed to the assertion script                                                                                                                                                                               | No       | -        | -                                 |
| `--keep-ttl <KEEP_TTL>`                       | -     | Record an expiry on the kept workspace, e.g. 24h or 7d (less than 50,000,000 days), so workspace prune --expired can delete it (requires --keep)                                                                                 | No       | -        | -                                 |
| `--clone-timeout <CLONE_TIMEOUT>`             | -     | How long to wait for the clone to finish with --data clone, e.g. 30s or 10m (default: 30m)                                                                                                                                       | No       | -        | -                                 |
| `--machine-user <MACHINE_USER>`               | -     | Machine user for seed, migration, and assertion script execution: its name, or `<auth>/<name>` to name its Auth service too                                                                                                      | No       | -        | -                                 |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

The source workspace is read-only. Without --target-workspace-id, the command creates a workspace in the source workspace's region and deletes it after success or failure; pass --keep to retain it for inspection. Right after creating the workspace it records a 24h expiry (unless --keep is given without --keep-ttl), so if the run is interrupted before the command can delete the workspace, workspace prune --expired removes it later. A designated target is retained and requires --yes. Clone mode copies TailorDB records only; it does not copy IdP users or file blobs. With --keep-ttl, the kept workspace records an expiry; it is not deleted automatically, but workspace prune --expired removes it once the expiry has passed. Command-line options take precedence over TAILOR_PLATFORM_ORGANIZATION_ID and TAILOR_PLATFORM_FOLDER_ID, including values loaded by --env-file, and an empty value of either variable is ignored.

#### tailordb migration validate

Run the migration and schema-drift checks that 'deploy' runs before changing anything, without deploying, and exit with a non-zero code when issues are found.

**Usage**

```
tailor tailordb migration validate [options]
```

**Options**

| Option                                          | Alias | Description                                                                                                                                                 | Required | Default | Env                            |
| ----------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>`                 | `-w`  | Workspace ID                                                                                                                                                | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`                           | `-p`  | Workspace profile                                                                                                                                           | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`                             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                                     | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--namespace <NAMESPACE>`                       | `-n`  | Target TailorDB namespace (validates all namespaces if not specified)                                                                                       | No       | -       | -                              |
| `--strict`                                      | -     | Also fail when a pending migration can drop data without an acknowledgment                                                                                  | No       | `false` | -                              |
| `--migration-skip-steps <MIGRATION_SKIP_STEPS>` | -     | Also check that 'deploy --migration-skip-steps' can skip these steps of a partially applied multi-step migration, as comma-separated namespace/step entries | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

While a multi-step migration is in progress, the command also says which step the next deploy resumes at, or which completed steps it runs again (`migrationInProgress.steps` with `--json`). It passes in both cases.

Migration scripts are checked across the full migration history, not only the pending migrations that `deploy` checks. Like `deploy`, the command bundles only the pending scripts and checks the machine user that runs them.

**See also:** For migration concepts, configuration, and workflow, see [TailorDB Migrations](../services/tailordb/migration.md); for testing, [Testing TailorDB Migrations](../services/tailordb/migration-testing.md); and for deployment and troubleshooting, [Operating TailorDB Migrations](../services/tailordb/migration-operations.md).

### tailordb replication

Inspect and repair replications of TailorDB tables into BigQuery.

**Usage**

```
tailor tailordb replication <command>
```

**Commands**

| Command                                                                 | Description                                                     |
| ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| [`tailordb replication list`](#tailordb-replication-list)               | List the TailorDB replications in the workspace.                |
| [`tailordb replication status`](#tailordb-replication-status)           | Show the state of each table a TailorDB replication writes.     |
| [`tailordb replication repair`](#tailordb-replication-repair)           | Rewrite tables of a TailorDB replication from their records.    |
| [`tailordb replication destination`](#tailordb-replication-destination) | Inspect the BigQuery datasets TailorDB replications write into. |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

#### tailordb replication list

List the TailorDB replications in the workspace.

**Usage**

```
tailor tailordb replication list [options]
```

**Options**

| Option                          | Alias | Description                                              | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                             | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                        | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                 | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited) | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

#### tailordb replication status

Show the state of each table a TailorDB replication writes.

**Usage**

```
tailor tailordb replication status [options] <name>
```

**Arguments**

| Argument | Description      | Required |
| -------- | ---------------- | -------- |
| `name`   | Replication name | Yes      |

**Options**

| Option                          | Alias | Description       | Required | Default | Env                            |
| ------------------------------- | ----- | ----------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID      | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile | No       | -       | `TAILOR_PLATFORM_PROFILE`      |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

A table is `PENDING` while it waits for its records to be copied, `BACKFILLING` while they are, `STREAMING` once changes are written as they happen, and `ERROR` when writing it failed, for example because the table was deleted in BigQuery. Run `tailor tailordb replication repair` to rewrite tables in `ERROR`.

#### tailordb replication repair

Rewrite tables of a TailorDB replication from their records.

**Usage**

```
tailor tailordb replication repair [options] <name>
```

**Arguments**

| Argument | Description      | Required |
| -------- | ---------------- | -------- |
| `name`   | Replication name | Yes      |

**Options**

| Option                          | Alias | Description                                     | Required | Default | Env                            |
| ------------------------------- | ----- | ----------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                    | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                               | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--yes`                         | `-y`  | Skip confirmation prompts                       | No       | `false` | -                              |
| `--type <TYPE>`                 | `-t`  | Type whose table to rewrite; repeat for several | No       | `[]`    | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Without `--type`, rewrites the tables in `ERROR`, such as a table deleted or replaced in BigQuery. With `--type`, rewrites those types' tables in any state but `PENDING` or `BACKFILLING`, and asks for confirmation first, since each table is copied again in full. The tables go to `PENDING`, and are rewritten shortly after; follow them with `tailor tailordb replication status`. The replication must be enabled, and its destination must have access to its dataset.

#### tailordb replication destination

Inspect the BigQuery datasets TailorDB replications write into.

**Usage**

```
tailor tailordb replication destination <command>
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                                                           | Description                                                  |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| [`tailordb replication destination list`](#tailordb-replication-destination-list) | List the TailorDB replication destinations in the workspace. |

##### tailordb replication destination list

List the TailorDB replication destinations in the workspace.

**Usage**

```
tailor tailordb replication destination list [options]
```

**Options**

| Option                          | Alias | Description                                              | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                             | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                        | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                 | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited) | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

A destination is `PENDING_PERMISSION` until its service account is granted the BigQuery Data Editor role on the dataset and the BigQuery Job User role on its project, and `ACTIVE` once `tailor deploy` finds the grant.

### tailordb erd (Beta)

The `tailordb erd` commands (export, diff, serve, deploy) are provided by the `@tailor-platform/sdk-plugin-tailordb-erd` CLI plugin. Install it next to the SDK and keep running `tailor tailordb erd <command>` as before:

```bash
npm install -D @tailor-platform/sdk-plugin-tailordb-erd
tailor tailordb erd export --namespace myNamespace
```

See the plugin's README for the full command reference.
