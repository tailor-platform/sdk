---
description: "Create, inspect, and delete workspaces, manage workspace users, apps, and expiry, see and release the deploy lock that commands take, and manage CLI profiles that pair a user with a workspace."
politty:
  index:
    title: "Workspace Commands"
    description: "Commands for managing workspaces and profiles."
---

# Workspace Commands

Commands for managing workspaces and profiles.

{{politty:command:workspace}}

## Deploy lock

These commands take the workspace's deploy lock, so that two of them never change one workspace at the same time, whoever runs them and wherever:

- `tailor deploy`, except with `--dry-run` or `--build-only`, and `tailor remove`
- `tailor tailordb migration sync`, `resolve`, and `rebaseline`, and `tailor tailordb migration test` in its target workspace (Beta)
- `tailor secret create`, `update`, and `delete`, and `tailor secret vault delete`
- `tailor authconnection delete`
- `tailor idpclient rotate-secret` and `resync-secret`
- `tailor staticwebsite deploy`, and `tailor tailordb erd deploy` (Beta)

The lock covers the whole workspace, so deploys of different applications to one workspace take turns too. Changes made in the console, through `tailor api`, or by an SDK version without the lock do not take it.

**Waiting for the lock:** While another run holds the lock, a command stops with `DEPLOY_LOCK_HELD` before it changes anything and tells who holds the lock, for which command, and since when. `--lock-wait-timeout <duration>`, such as `--lock-wait-timeout 5m`, makes it wait that long first. `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` sets the same for every command, which suits CI. The programmatic API takes `lockWaitTimeout` in milliseconds and does not read the variable.

**While a migration still runs (Beta):** The script of a TailorDB migration can go on after the deploy that started it ended. `tailor deploy`, `tailor remove`, and the `tailor tailordb migration` commands above wait for it too, within the same time, and then stop with `MIGRATION_EXECUTION_ACTIVE`. A deploy that continues a [multi-step migration](../services/tailordb/migration.md#splitting-a-migration-into-steps) waits for it without a limit.

**When a run ends early:** Ctrl-C, `SIGTERM`, and closing the terminal release the lock before the command exits; a second Ctrl-C or `SIGTERM` exits at once. The lock of a run that was killed, or that can no longer reach the Platform, ends by itself within about a minute.

**When a run loses the lock:** A run that cannot renew its lock for about a minute, for example because the machine went to sleep, or whose lock someone released, stops with `DEPLOY_LOCK_LOST`. What it changed until then stays, so run the command again. When `tailor deploy` had put TailorDB tables into [maintenance mode](../services/tailordb/migration-operations.md#maintenance-mode), it takes the lock again if no other run has it and ends maintenance mode for the namespaces where it completed a migration and left none partway. A warning lists the tables that stay in maintenance mode, and the next deploy that completes releases them. The next deploy resumes a [multi-step migration](../services/tailordb/migration.md#splitting-a-migration-into-steps) left in progress. It stops at any other migration whose script had started but which was not recorded as applied, until you [settle it](../services/tailordb/migration.md#settling-a-migration-that-stays-in-progress).

**Commands in a deploy hook:** A `tailor` command that an `onDeployed` hook runs with `ctx.exec` uses the lock of the deploy when it changes the same workspace, so it neither waits nor fails. So does one that the hook starts another way, unless a script of yours runs several `deploy()` calls at the same time.

To see who holds the lock, run [`tailor workspace lock get`](./workspace.md#workspace-lock-get). To stop a run that must not go on and that you cannot interrupt, pass the lock ID it shows to [`tailor workspace lock release`](./workspace.md#workspace-lock-release).

{{politty:command:profile}}
