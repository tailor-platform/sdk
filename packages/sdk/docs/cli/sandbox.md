---
description: "List, inspect and destroy sandboxes from the tailor CLI."
---

# Sandbox Commands

Commands for the sandboxes that Functions and Workflow jobs create with `tailor.sandbox`. Sandboxes are a beta feature.

A command takes a sandbox by its ID, or with `--name` (`--sandbox-name` for `executions`) by the name it was created with. A name finds only a sandbox that is not destroyed.

## sandbox

Manage sandboxes (beta)

**Usage**

```
tailor sandbox [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                     | Description                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [`sandbox list`](#sandbox-list)             | List the sandboxes of the workspace (beta). Destroyed ones are listed only with --all or --status. |
| [`sandbox get`](#sandbox-get)               | Get sandbox details (beta).                                                                        |
| [`sandbox destroy`](#sandbox-destroy)       | Destroy a sandbox (beta). Its files are deleted, and a command running in it stops.                |
| [`sandbox executions`](#sandbox-executions) | List the command executions of a sandbox, or get one (beta).                                       |

### sandbox destroy

Destroy a sandbox (beta). Its files are deleted, and a command running in it stops.

**Usage**

```
tailor sandbox destroy [options] [sandbox-id]
```

**Arguments**

| Argument     | Description                | Required |
| ------------ | -------------------------- | -------- |
| `sandbox-id` | Sandbox ID (or use --name) | No       |

**Options**

| Option                          | Alias | Description                                                         | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--name <NAME>`                 | `-n`  | Name of a sandbox that is not destroyed (instead of the sandbox ID) | No       | -       | -                              |
| `--yes`                         | `-y`  | Skip confirmation prompts                                           | No       | `false` | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**Destroy a sandbox by ID**

```bash
$ tailor sandbox destroy <sandbox-id>
```

**Destroy a sandbox by name without confirmation**

```bash
$ tailor sandbox destroy --name chat-123 --yes
```

### sandbox executions

List the command executions of a sandbox, or get one (beta).

**Usage**

```
tailor sandbox executions [options] [execution-id]
```

**Arguments**

| Argument       | Description                               | Required |
| -------------- | ----------------------------------------- | -------- |
| `execution-id` | Execution ID (if provided, shows details) | No       |

**Options**

| Option                          | Alias | Description                                                                                | Required | Default  | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------ | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                               | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                          | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--sandbox-id <SANDBOX_ID>`     | -     | Sandbox whose executions to list (list mode only)                                          | No       | -        | -                              |
| `--sandbox-name <SANDBOX_NAME>` | -     | Name of a sandbox that is not destroyed, instead of --sandbox-id (list mode only)          | No       | -        | -                              |
| `--status <STATUS>`             | `-s`  | Filter by status (RUNNING, SUCCESS, FAILED, TIMED_OUT, CANCELED, UNKNOWN) (list mode only) | No       | -        | -                              |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                                                   | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0: unlimited)                                           | No       | `50`     | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**List the executions of a sandbox (default: 50)**

```bash
$ tailor sandbox executions --sandbox-name chat-123
```

**Filter by status**

```bash
$ tailor sandbox executions --sandbox-id <sandbox-id> -s FAILED
```

**Get one execution**

```bash
$ tailor sandbox executions <execution-id>
```

### sandbox get

Get sandbox details (beta).

**Usage**

```
tailor sandbox get [options] [sandbox-id]
```

**Arguments**

| Argument     | Description                | Required |
| ------------ | -------------------------- | -------- |
| `sandbox-id` | Sandbox ID (or use --name) | No       |

**Options**

| Option                          | Alias | Description                                                         | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--name <NAME>`                 | `-n`  | Name of a sandbox that is not destroyed (instead of the sandbox ID) | No       | -       | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Examples**

**Get a sandbox by ID**

```bash
$ tailor sandbox get <sandbox-id>
```

**Get a sandbox by name**

```bash
$ tailor sandbox get --name chat-123
```

### sandbox list

List the sandboxes of the workspace (beta). Destroyed ones are listed only with --all or --status.

**Usage**

```
tailor sandbox list [options]
```

**Options**

| Option                          | Alias | Description                                                            | Required | Default  | Env                            |
| ------------------------------- | ----- | ---------------------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                           | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                      | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--status <STATUS>`             | `-s`  | Filter by status (PROVISIONING, RUNNING, SUSPENDED, DESTROYED, FAILED) | No       | -        | -                              |
| `--all`                         | -     | Include destroyed sandboxes                                            | No       | `false`  | -                              |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                               | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited)               | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.
