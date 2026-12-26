---
description: "Create and manage Secret Manager vaults and secrets from the tailor CLI."
---

# Secret Commands

Commands for managing Secret Manager vaults and secrets.

## secret

Manage Secret Manager vaults and secrets.

**Usage**

```
tailor secret [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                           | Description                   |
| --------------------------------- | ----------------------------- |
| [`secret vault`](#secret-vault)   | Manage Secret Manager vaults. |
| [`secret create`](#secret-create) | Create a secret in a vault.   |
| [`secret update`](#secret-update) | Update a secret in a vault.   |
| [`secret list`](#secret-list)     | List all secrets in a vault.  |
| [`secret delete`](#secret-delete) | Delete a secret in a vault.   |

### secret create

Create a secret in a vault.

**Usage**

```
tailor secret create [options]
```

**Options**

| Option                                    | Alias | Description                                                                         | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--vault-name <VAULT_NAME>`               | `-V`  | Vault name                                                                          | Yes      | -       | -                                 |
| `--name <NAME>`                           | `-n`  | Secret name                                                                         | Yes      | -       | -                                 |
| `--value <VALUE>`                         | `-v`  | Secret value (read from standard input when omitted)                                | No       | -       | -                                 |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                           | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m) | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Pass the value with `--value`, or omit `--value` and pipe the value in to keep it out of shell history and process listings, for example `printf '%s' "$STRIPE_KEY" | tailor secret create --vault-name api-keys --name stripe-secret-key`. A piped value can be up to 128 KiB, and one trailing newline is removed from it. In a vault managed by `defineSecretManager()`, the command asks for confirmation before releasing the vault from the config, which needs an interactive terminal, so pass `--yes` when piping the value.

### secret delete

Delete a secret in a vault.

**Usage**

```
tailor secret delete [options]
```

**Options**

| Option                                    | Alias | Description                                                                         | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--vault-name <VAULT_NAME>`               | `-V`  | Vault name                                                                          | Yes      | -       | -                                 |
| `--name <NAME>`                           | `-n`  | Secret name                                                                         | Yes      | -       | -                                 |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                           | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m) | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### secret list

List all secrets in a vault.

**Usage**

```
tailor secret list [options]
```

**Options**

| Option                          | Alias | Description                                              | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                             | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                        | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--vault-name <VAULT_NAME>`     | `-V`  | Vault name                                               | Yes      | -        | -                              |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                 | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited) | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### secret update

Update a secret in a vault.

**Usage**

```
tailor secret update [options]
```

**Options**

| Option                                    | Alias | Description                                                                         | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--vault-name <VAULT_NAME>`               | `-V`  | Vault name                                                                          | Yes      | -       | -                                 |
| `--name <NAME>`                           | `-n`  | Secret name                                                                         | Yes      | -       | -                                 |
| `--value <VALUE>`                         | `-v`  | Secret value (read from standard input when omitted)                                | No       | -       | -                                 |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                           | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m) | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Pass the value with `--value`, or omit `--value` and pipe the value in to keep it out of shell history and process listings, for example `printf '%s' "$STRIPE_KEY" | tailor secret update --vault-name api-keys --name stripe-secret-key`. A piped value can be up to 128 KiB, and one trailing newline is removed from it. In a vault managed by `defineSecretManager()`, the command asks for confirmation before releasing the vault from the config, which needs an interactive terminal, so pass `--yes` when piping the value.

### secret vault

Manage Secret Manager vaults.

**Usage**

```
tailor secret vault [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                       | Description                                      |
| --------------------------------------------- | ------------------------------------------------ |
| [`secret vault create`](#secret-vault-create) | Create a new Secret Manager vault.               |
| [`secret vault delete`](#secret-vault-delete) | Delete a Secret Manager vault.                   |
| [`secret vault list`](#secret-vault-list)     | List all Secret Manager vaults in the workspace. |

#### secret vault create

Create a new Secret Manager vault.

**Usage**

```
tailor secret vault create [options] <name>
```

**Arguments**

| Argument                | Description | Required |
| ----------------------- | ----------- | -------- |
| `name`, `--name <NAME>` | Vault name  | Yes      |

**Options**

| Option                          | Alias | Description       | Required | Default | Env                            |
| ------------------------------- | ----- | ----------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID      | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile | No       | -       | `TAILOR_PLATFORM_PROFILE`      |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

#### secret vault delete

Delete a Secret Manager vault.

**Usage**

```
tailor secret vault delete [options] <name>
```

**Arguments**

| Argument                | Description | Required |
| ----------------------- | ----------- | -------- |
| `name`, `--name <NAME>` | Vault name  | Yes      |

**Options**

| Option                                    | Alias | Description                                                                         | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                           | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m) | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

#### secret vault list

List all Secret Manager vaults in the workspace.

**Usage**

```
tailor secret vault list [options]
```

**Options**

| Option                          | Alias | Description                                              | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                             | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                        | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                 | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited) | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.
