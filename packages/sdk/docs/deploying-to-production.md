---
description: "Deploy a change to production or any workspace whose records must be kept: generate the migration and its backfill, rehearse it on a copy of the records, get approval before destructive commands, deploy, and confirm the deploy landed."
---

# Deploying to Production

Follow these steps when `tailor deploy` targets a workspace whose records must survive the change: production, or a shared staging workspace. When the project deploys that workspace from CI, such as a [tag target](./github-actions.md#tag-target-recommended-for-production), steps 1 to 4 still apply, and the CI workflow runs step 5.

Pass `-w <workspace>` to every command below that reads or writes the workspace. Without it, commands fall back to `TAILOR_PLATFORM_WORKSPACE_ID` or the profile, and `tailor deploy` then to the workspace it last deployed this config to (see [Workspace ID Priority](./cli-reference.md#workspace-id-priority)).

## 1. Read the starting state

- Run `tailor tailordb migration status -w <workspace>` (Beta) for the deployed checkpoint and the pending migrations.
- Record what the change touches with read-only queries (`tailor query -w <workspace> --engine sql` with `SELECT`): the row count of each table it changes, and the highest number each serial field it changes holds. Compare serial values by their number: as strings, `CUST_9` sorts above `CUST_10`.

Done when you know the workspace, its checkpoint, and the records each table change touches.

## 2. Generate the migration and its backfill (Beta)

With `migration` configured on a namespace, a table change reaches the workspace only through a migration: run `tailor tailordb migration generate` after the last table edit (see [Migration Workflow](./services/tailordb/migration.md#migration-workflow)). A namespace without `migration` has no backfill step: [add migrations](./services/tailordb/migration.md#adding-migrations-to-an-existing-project) and deploy them before you change a table that has records.

In `migrate.ts`, make the existing records satisfy the new schema: a value for each new required field, and no duplicates under a new unique constraint. When the script writes a serial field, set the field's `start` above the highest number the field holds once the script has run (see [Generated Files](./services/tailordb/migration.md#generated-files)). Otherwise the deploy succeeds, and later records get numbers the script already wrote: on a unique field, their creates fail with `key already exists`. A deploy that already shipped such a `start` is fixed by a migration that raises `start` the same way.

Test each script locally (see [Testing Migrations Locally](./services/tailordb/migration.md#testing-migrations-locally)), then run `tailor tailordb migration validate -w <workspace> --strict`.

Done when `migration validate --strict` passes and the tests of each `migrate.ts` pass.

## 3. Rehearse on a copy of the records (Beta)

When a pending migration has a `migrate.ts`, or adds a required or unique constraint to a table with records, run `tailor tailordb migration test -w <workspace> --data clone`. It copies the workspace's records into a temporary workspace, runs the pending migrations there, and deletes it; the source workspace is not modified (see [Clone mode](./services/tailordb/migration.md#clone-mode)). Pass `--assert <file>` to check the migrated records, or `--keep --keep-ttl 24h` to query them yourself, and delete the kept workspace when you are done.

Create test records only on such a copy.

Done when the rehearsal passes and the migrated records hold the values you expect.

## 4. Get approval for destructive commands

A request to deploy a change covers the steps on this page: read-only commands, the rehearsal, and `tailor deploy`. Run the commands below on the workspace only after its owner approves that command, including when an error's suggestion names it:

- Delete records, tables, or the workspace: `tailor deploy --yes`, which accepts everything a deploy asks to confirm (see the Confirmation list under [`deploy`](./cli/application.md#deploy)), `tailor deploy --no-schema-check`, `tailor tailordb migration sync`, `tailor tailordb migration resolve`, `tailor tailordb truncate`, `tailor seed apply --truncate`, `tailor remove`, `tailor workspace delete`, and `tailor workspace prune`.
- Accept data loss or rewrite the migration history (Beta): `tailor tailordb migration script <N> --no-script`, `tailor tailordb migration generate --init`, and `tailor tailordb migration rebaseline`.
- Write records or run the app's code on them: `tailor query` that inserts, updates, or deletes, GraphQL mutations, `tailor seed apply`, `tailor executor trigger`, `tailor workflow start`, `tailor function run`, and `tailor api` methods that change something.
- Deploy a baseline over the workspace: `tailor tailordb migration test --target-workspace-id <workspace> --yes` (Beta).

## 5. Deploy

1. Run `tailor deploy -w <workspace> --dry-run --json`. Check that `changes` lists only what you meant to change. When the plan needs a confirmation, `--dry-run` lists it without asking; bring it to the owner (step 4).
2. Run `tailor deploy -w <workspace>`. With `--json` or without a terminal, a deploy that needs a confirmation stops instead of applying. Pending migrations run first. With the default [maintenance mode](./services/tailordb/migration.md#maintenance-mode), their tables refuse GraphQL writes until the migrations finish.
3. When it fails, read the error's `suggestion` and follow [Failure Recovery](./services/tailordb/migration.md#failure-recovery).

## 6. Confirm the deploy landed

- `tailor deploy -w <workspace> --dry-run --json`: `summary.create`, `update`, `delete`, and `replace` are all `0` once the workspace runs the local code.
- `tailor tailordb migration status -w <workspace>` (Beta): no migration is pending.
- Read the records again and compare with step 1: they hold the step 1 state plus the intended change, such as the values the script filled in.
- `tailor executor jobs <name> -w <workspace>` lists an executor's jobs. A schedule executor queues its upcoming runs ahead of time as `PENDING` jobs. `tailor executor jobs <name> <job-id> -w <workspace>` shows a job's `scheduledAt`; the job is late only once that time has passed.

Done when the summary is all `0`, no migration is pending, and the records match step 1 plus the intended change.

## Schema check failures (Beta)

| Error                           | Cause                                              | Next step                                                                                                                                                                                         |
| ------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MIGRATION_SCHEMA_CHECK_FAILED` | The local tables differ from the latest migration. | Run `tailor tailordb migration generate`. When the latest migration is deployed to no workspace, you can instead delete its directory, generate it again, and carry your `migrate.ts` edits over. |
| `MIGRATION_REMOTE_DRIFT`        | The deployed tables differ from their checkpoint.  | See [Remote schema drift detected](./services/tailordb/migration.md#remote-schema-drift-detected). A fix that rewrites the deployed tables, such as `migration sync`, needs approval (step 4).    |

`--no-schema-check` skips both checks. It is for recovery and needs approval (step 4).
