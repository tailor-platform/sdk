# Tailor Platform SDK

`@tailor-platform/sdk` is a TypeScript SDK for building applications on the [Tailor Platform](https://docs.tailor.tech/).

## Overview

Tailor Platform is a headless business platform that provides backend services for building enterprise applications. The SDK enables you to:

- Define type-safe database schemas with TailorDB
- Create custom GraphQL resolvers with business logic
- Set up event-driven executors for automation
- Orchestrate complex workflows with multiple jobs
- Configure authentication and authorization

All configurations are written in TypeScript, providing full type safety.

## Installation

```bash
npm install @tailor-platform/sdk
# OR
yarn add @tailor-platform/sdk
# OR
pnpm add @tailor-platform/sdk
# OR
bun add @tailor-platform/sdk
```

## Quick Start

Create a new project using the CLI:

```bash
npm create @tailor-platform/sdk -- --template hello-world my-app
cd my-app
npm run deploy -- --workspace-id <your-workspace-id>
```

See [Available Templates](https://github.com/tailor-platform/sdk/tree/main/packages/create-sdk#available-templates) for more options.

For more details, see the [Quickstart Guide](./docs/quickstart.md).

## Agent Skill

Install the `tailor` skill from the locally installed SDK package:

```bash
npx @tailor-platform/sdk skills add

# Or refresh all skills owned by this CLI
npx @tailor-platform/sdk skills sync
```

This sources the skill from `node_modules/@tailor-platform/sdk/agent-skills`
so the skill version always matches the installed SDK version. Files are copied
into the current project under `.agents/skills` and `.claude/skills`, so rerun
`skills sync` after upgrading the SDK.

With pnpm 12.11.0 or later, you can instead approve the SDK's skills with `pnpm approve` and let
pnpm link them. See [Linking the skill with pnpm](./docs/cli/skills.md#linking-the-skill-with-pnpm).

`skills agents` keeps a block that points coding agents at the docs of the
installed SDK in `AGENTS.md`, and in an existing `CLAUDE.md` (or
`.claude/CLAUDE.md` when there is no `CLAUDE.md`) that does not import
`AGENTS.md`. It removes the block from the other `CLAUDE.md` files. The text
outside the block's markers is kept, and a file left empty is removed.
`skills add` and `skills sync` print a reminder when `skills agents` would
change one of these files. `skills agents --remove` removes the block from all
of them.

```bash
npx @tailor-platform/sdk skills agents
```

By default, Claude Code reads an `AGENTS.md` only when no `CLAUDE.md`,
`.claude/CLAUDE.md`, or `CLAUDE.local.md` is in the working directory or above
it, other than your `~/.claude/CLAUDE.md`. When a project without a `CLAUDE.md`
has such a file, add a `CLAUDE.md` containing `@AGENTS.md` next to the project's
`AGENTS.md`, or import the `AGENTS.md` from that file by its relative path.

## Learn More

### Configuration

- [Configuration](./docs/configuration.md) - Application and service configuration

### Services

| Service                                            | Description                                  |
| -------------------------------------------------- | -------------------------------------------- |
| [TailorDB](./docs/services/tailordb/index.md)      | Type-safe database schema definition         |
| [Resolver](./docs/services/resolver.md)            | Custom GraphQL resolvers with business logic |
| [Executor](./docs/services/executor.md)            | Event-driven handlers for automation         |
| [Workflow](./docs/services/workflow.md)            | Job orchestration for complex operations     |
| [Auth](./docs/services/auth.md)                    | Authentication and authorization             |
| [IdP](./docs/services/idp.md)                      | Built-in identity provider                   |
| [Static Website](./docs/services/staticwebsite.md) | Static file hosting                          |
| [Secret Manager](./docs/services/secret.md)        | Secure credential storage                    |

### Guides

- [Multi-Environment Configuration](./docs/multi-environment.md) - Deploying one config to multiple workspaces
- [Workspace Configuration](./docs/workspace.md) - Declaring every service and application of a workspace in one config (Beta)
- [Cloning Application Data](./docs/data-clone.md) - Copying an application's data from one workspace to another
- [Deploying to Production](./docs/deploying-to-production.md) - Deploying a change to a workspace whose records must be kept
- [Runtime API](./docs/runtime.md) - Typed wrappers for `tailor.iconv`, `tailor.secretmanager`, `tailor.idp`, `tailor.workflow`, `tailor.context`, `tailor.authconnection`, and `tailordb.file`
- [Testing Guide](./docs/testing.md) - Unit and E2E testing patterns
- [CLI Reference](./docs/cli-reference.md) - Command-line interface documentation

### Templates

See [Create Tailor Platform SDK](https://github.com/tailor-platform/sdk/tree/main/packages/create-sdk) for available project templates.

## Requirements

- Node.js 22 (22.22.2 or later), 24 (24.15.0 or later), or 26 and later (or Bun)
- A Tailor Platform account ([request access](https://www.tailor.tech/demo))
