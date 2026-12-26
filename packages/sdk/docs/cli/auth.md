---
description: "Manage Auth service resources from the tailor CLI: authorize and revoke auth connections, get machine user tokens and rotate their secrets, inspect OAuth2 clients, and rotate IdP client secrets."
---

# Auth Resource Commands

Commands for managing Auth service resources (auth connections, machine users, and OAuth2 clients) and IdP clients.

## authconnection

Manage auth connections.

**Usage**

```
tailor authconnection [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                                 | Description                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [`authconnection authorize`](#authconnection-authorize) | Authorize an auth connection via OAuth2 flow.                                         |
| [`authconnection list`](#authconnection-list)           | List all auth connections.                                                            |
| [`authconnection open`](#authconnection-open)           | Open the auth connections page in the Tailor Platform Console.                        |
| [`authconnection revoke`](#authconnection-revoke)       | Revoke an auth connection's tokens (keeps the connection; use 'delete' to remove it). |
| [`authconnection delete`](#authconnection-delete)       | Delete an auth connection entirely.                                                   |

### authconnection authorize

Authorize an auth connection via OAuth2 flow.

**Usage**

```
tailor authconnection authorize [options]
```

**Options**

| Option                          | Alias | Description                                | Required | Default                  | Env                            |
| ------------------------------- | ----- | ------------------------------------------ | -------- | ------------------------ | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                               | No       | -                        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                          | No       | -                        | `TAILOR_PLATFORM_PROFILE`      |
| `--name <NAME>`                 | `-n`  | Auth connection name                       | Yes      | -                        | -                              |
| `--scopes <SCOPES>`             | -     | OAuth2 scopes to request (comma-separated) | No       | `"openid,profile,email"` | -                              |
| `--port <PORT>`                 | -     | Local callback server port                 | No       | `8080`                   | -                              |
| `--no-browser`                  | -     | Don't open browser automatically           | No       | `false`                  | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### authconnection delete

Delete an auth connection entirely.

**Usage**

```
tailor authconnection delete [options]
```

**Options**

| Option                                    | Alias | Description                                                                         | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                        | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                   | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--name <NAME>`                           | `-n`  | Auth connection name                                                                | Yes      | -       | -                                 |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                           | No       | `false` | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m) | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### authconnection list

List all auth connections.

**Usage**

```
tailor authconnection list [options]
```

**Options**

| Option                          | Alias | Description                                              | Required | Default  | Env                            |
| ------------------------------- | ----- | -------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                             | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                        | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                 | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited) | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### authconnection open

Open the auth connections page in the Tailor Platform Console.

**Usage**

```
tailor authconnection open [options]
```

**Options**

| Option                          | Alias | Description       | Required | Default | Env                            |
| ------------------------------- | ----- | ----------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID      | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile | No       | -       | `TAILOR_PLATFORM_PROFILE`      |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### authconnection revoke

Revoke an auth connection's tokens (keeps the connection; use 'delete' to remove it).

**Usage**

```
tailor authconnection revoke [options]
```

**Options**

| Option                          | Alias | Description               | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID              | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile         | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--name <NAME>`                 | `-n`  | Auth connection name      | Yes      | -       | -                              |
| `--yes`                         | `-y`  | Skip confirmation prompts | No       | `false` | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Revoke invalidates the connection's active session and tokens but keeps the connection and its stored credentials, so it can be re-authorized later. Use `delete` to remove the connection entirely.

## machineuser

Manage machine users in your Tailor Platform application.

**Usage**

```
tailor machineuser [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                                   | Description                                                    |
| --------------------------------------------------------- | -------------------------------------------------------------- |
| [`machineuser list`](#machineuser-list)                   | List the machine users of the Auth services the config uses.   |
| [`machineuser token`](#machineuser-token)                 | Get an access token for a machine user.                        |
| [`machineuser rotate-secret`](#machineuser-rotate-secret) | Replace a machine user's client secret, keeping its client ID. |

### machineuser list

List the machine users of the Auth services the config uses.

**Usage**

```
tailor machineuser list [options]
```

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default  | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -        | `TAILOR_CONFIG_PATH`           |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                                                                | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited)                                                | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

### machineuser rotate-secret

Replace a machine user's client secret, keeping its client ID.

**Usage**

```
tailor machineuser rotate-secret [options] <name>
```

**Arguments**

| Argument | Description                                                                                                             | Required |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | -------- |
| `name`   | Machine user name, or `<auth>/<name>` to name its Auth service too. Without a config file, `<auth>/<name>` is required. | Yes      |

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |
| `--yes`                         | `-y`  | Skip confirmation prompts                                                                               | No       | `false` | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

The old secret stops working at once, and access tokens already issued to the machine user are revoked, although requests made with them may still succeed for a few minutes. The new secret is printed only once.

### machineuser token

Get an access token for a machine user.

**Usage**

```
tailor machineuser token [options] [name]
```

**Arguments**

| Argument | Description                                                                                                                                                          | Required |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `name`   | Machine user name, or `<auth>/<name>` to name its Auth service too. Falls back to TAILOR_PLATFORM_MACHINE_USER_NAME, then the active profile's default machine user. | No       |

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

## oauth2client

Manage OAuth2 clients in your Tailor Platform application.

**Usage**

```
tailor oauth2client [command]
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                   | Description                                                   |
| ----------------------------------------- | ------------------------------------------------------------- |
| [`oauth2client list`](#oauth2client-list) | List the OAuth2 clients of the Auth services the config uses. |
| [`oauth2client get`](#oauth2client-get)   | Get OAuth2 client credentials (including client secret).      |

### oauth2client list

List the OAuth2 clients of the Auth services the config uses.

**Usage**

```
tailor oauth2client list [options]
```

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default  | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | -------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -        | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -        | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -        | `TAILOR_CONFIG_PATH`           |
| `--order <ORDER>`               | -     | Sort order (asc or desc)                                                                                | No       | `"desc"` | -                              |
| `--limit <LIMIT>`               | `-l`  | Maximum number of items to return (0 or omit: unlimited)                                                | No       | -        | -                              |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Output:**

Returns a list of OAuth2 clients with the following fields:

- `name` - Client name
- `authNamespace` - Auth service the client belongs to
- `description` - Client description
- `clientId` - OAuth2 client ID
- `grantTypes` - Supported grant types (e.g., `authorization_code`, `refresh_token`)
- `redirectUris` - Registered redirect URIs
- `createdAt` - Creation timestamp

### oauth2client get

Get OAuth2 client credentials (including client secret).

**Usage**

```
tailor oauth2client get [options] <name>
```

**Arguments**

| Argument | Description                                                         | Required |
| -------- | ------------------------------------------------------------------- | -------- |
| `name`   | OAuth2 client name, or `<auth>/<name>` to name its Auth service too | Yes      |

**Options**

| Option                          | Alias | Description                                                                                             | Required | Default | Env                            |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------ |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                            | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID` |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                       | No       | -       | `TAILOR_PLATFORM_PROFILE`      |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory) | No       | -       | `TAILOR_CONFIG_PATH`           |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Output:**

Returns the OAuth2 client credentials with the following fields:

- `name` - Client name
- `description` - Client description
- `clientId` - OAuth2 client ID
- `clientSecret` - OAuth2 client secret
- `grantTypes` - Supported grant types
- `redirectUris` - Registered redirect URIs
- `createdAt` - Creation timestamp

## idpclient

Manage IdP clients in your Tailor Platform application.

**Usage**

```
tailor idpclient <command>
```

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Commands**

| Command                                               | Description                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [`idpclient rotate-secret`](#idpclient-rotate-secret) | Replace an IdP client's client secret, keeping its client ID.                                     |
| [`idpclient resync-secret`](#idpclient-resync-secret) | Write an IdP client's current secret to the vault tailor deploy creates for it, without rotating. |

### idpclient resync-secret

Write an IdP client's current secret to the vault tailor deploy creates for it, without rotating.

**Usage**

```
tailor idpclient resync-secret [options] <name>
```

**Arguments**

| Argument | Description                                                                                                        | Required |
| -------- | ------------------------------------------------------------------------------------------------------------------ | -------- |
| `name`   | IdP client name, or `<idp>/<name>` to name its IdP service too. Without a config file, `<idp>/<name>` is required. | Yes      |

**Options**

| Option                                    | Alias | Description                                                                                                                                           | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                                                                                          | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                                                                                     | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                               | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--vault-name <VAULT_NAME>`               | -     | Vault to write the secret to, when no Auth service's built-in IdP reads it for this client. Must be the vault `tailor deploy` creates for the client. | No       | -       | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m)                                                                   | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

Use it when `rotate-secret` rotated the secret but could not write it to the vault. Each run writes the IdP client's current secret to the vault. A vault that no Auth service's builtin IdP reads for the client is written only when `--vault-name` names it.

### idpclient rotate-secret

Replace an IdP client's client secret, keeping its client ID.

**Usage**

```
tailor idpclient rotate-secret [options] <name>
```

**Arguments**

| Argument | Description                                                                                                        | Required |
| -------- | ------------------------------------------------------------------------------------------------------------------ | -------- |
| `name`   | IdP client name, or `<idp>/<name>` to name its IdP service too. Without a config file, `<idp>/<name>` is required. | Yes      |

**Options**

| Option                                    | Alias | Description                                                                                                                                           | Required | Default | Env                               |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | --------------------------------- |
| `--workspace-id <WORKSPACE_ID>`           | `-w`  | Workspace ID                                                                                                                                          | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`    |
| `--profile <PROFILE>`                     | `-p`  | Workspace profile                                                                                                                                     | No       | -       | `TAILOR_PLATFORM_PROFILE`         |
| `--config <CONFIG>`                       | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                               | No       | -       | `TAILOR_CONFIG_PATH`              |
| `--yes`                                   | `-y`  | Skip confirmation prompts                                                                                                                             | No       | `false` | -                                 |
| `--vault-name <VAULT_NAME>`               | -     | Vault to write the secret to, when no Auth service's built-in IdP reads it for this client. Must be the vault `tailor deploy` creates for the client. | No       | -       | -                                 |
| `--lock-wait-timeout <LOCK_WAIT_TIMEOUT>` | -     | How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m)                                                                   | No       | `"0s"`  | `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT` |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

**Notes**

The old secret stops working at once. Tokens already issued to the client are not revoked. When an Auth service's builtin IdP reads the client's secret from the vault `tailor deploy` creates for it, the new secret is also written there, so logins keep working. If that vault exists but nothing reads it for the client, the command stops before rotating unless `--vault-name` names it. If the write fails, the new secret is still printed and the command exits with an error; run `resync-secret` to write the vault again without rotating. The new secret is printed only once.
