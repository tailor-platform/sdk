---
description: "Build your own SDK plugin by implementing the Plugin interface and its definition-time and generation-time hooks."
---

# Custom Plugins (Beta)

> **Beta Feature**: The custom plugin API is in beta and may change in future releases.

Create your own plugins by implementing the `Plugin` interface.

## Requirements

**Plugins with definition-time hooks must use default export**:

```typescript
// plugin.ts
const myPlugin: Plugin = {
  id: "@my-company/my-plugin",
  // ...
};

export default myPlugin; // Required: must be default export
```

This is required so that other plugins and generation-time hooks can use plugin-generated TailorDB tables via `getGeneratedTable()`.

When a plugin factory rejects its options while loading the config, throw
`PluginValidationError` from `@tailor-platform/sdk` to give the failure a
stable code, recovery suggestion, and JSON context. The CLI prints the code,
message, and suggestion at the config file; `--json` also includes the context.

```typescript
import { PluginValidationError } from "@tailor-platform/sdk";

throw new PluginValidationError({
  code: "MY_PLUGIN_OPTIONS_INVALID",
  message: "The output directory is empty.",
  suggestion: "Set a non-empty output directory.",
  context: { pluginId: "@my-company/my-plugin", option: "outputDir" },
});
```

## Plugin Interface

```typescript
interface Plugin<TableConfig = unknown, PluginConfig = unknown> {
  readonly id: string;
  readonly description: string;
  readonly importPath?: string;
  readonly tableConfigRequired?: boolean | ((pluginConfig?: PluginConfig) => boolean);
  readonly pluginConfig?: PluginConfig;

  // Definition-time hooks
  onTableLoaded?(
    context: PluginTableProcessContext<TableConfig, PluginConfig>,
  ): TablePluginOutput | Promise<TablePluginOutput>;
  onTailorDBNamespaceLoaded?(
    context: TailorDBNamespaceLoadedContext<PluginConfig>,
  ): PluginOutput | Promise<PluginOutput>;

  // Generation-time hooks
  onTailorDBReady?(
    context: TailorDBReadyContext<PluginConfig>,
  ): GeneratorResult | Promise<GeneratorResult>;
  onResolverReady?(
    context: ResolverReadyContext<PluginConfig>,
  ): GeneratorResult | Promise<GeneratorResult>;
  onExecutorReady?(
    context: ExecutorReadyContext<PluginConfig>,
  ): GeneratorResult | Promise<GeneratorResult>;
  onDeployed?(
    context: DeployedContext<PluginConfig>,
  ): void | DeployedHookResult | Promise<void | DeployedHookResult>;
}
```

| Property              | Required                         | Description                                                                                      |
| --------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------ |
| `id`                  | Yes                              | Unique plugin identifier (e.g., `"@my-company/soft-delete"`)                                     |
| `description`         | Yes                              | Human-readable description                                                                       |
| `importPath`          | When using definition-time hooks | Path resolvable from `tailor.config.ts` directory. Used for import statements in generated code. |
| `tableConfigRequired` | No                               | Whether per-table config is required when attaching via `.plugin()`. Default: optional.          |
| `pluginConfig`        | No                               | Plugin-level config passed via `definePlugins()`. Set via factory function.                      |

## Hook Reference

### onTableLoaded

**Trigger**: Called once for each TailorDB table that has `.plugin({ pluginId: config })` attached.

**Context** (`PluginTableProcessContext`):

| Field          | Type              | Description                                |
| -------------- | ----------------- | ------------------------------------------ |
| `table`        | `TailorAnyDBType` | The TailorDB table being processed         |
| `tableConfig`  | `TableConfig`     | Per-table config from `.plugin()`          |
| `pluginConfig` | `PluginConfig`    | Plugin-level config from `definePlugins()` |
| `namespace`    | `string`          | Namespace of the TailorDB table            |

**Returns** (`TablePluginOutput`):

| Field       | Type                                            | Description                                            |
| ----------- | ----------------------------------------------- | ------------------------------------------------------ |
| `tables`    | `Record<string, TailorAnyDBType>`               | Additional TailorDB tables to generate (keyed by kind) |
| `resolvers` | `PluginGeneratedResolver[]`                     | Additional resolvers to generate                       |
| `executors` | `PluginGeneratedExecutor[]`                     | Additional executors to generate                       |
| `extends`   | `{ fields?: Record<string, TailorAnyDBField> }` | Fields to add to the source table                      |

Resolvers returned by `onTableLoaded` or `onTailorDBNamespaceLoaded` are loaded, bundled, and deployed to
the resolver namespace (a `resolver` key in your config) with the same name as the hook's TailorDB
namespace (a `db` key). These are separate namespaces that only share the name: with
`db: { main: ... }` and `resolver: { billing: ... }`, generated resolvers go to a `main` resolver
namespace, not `billing`. If you configure a resolver namespace with that name, generated resolvers
join its configured files and use its `defaultPermission`. Otherwise, a resolver namespace is created
automatically, except in a [workspace config](#workspace-configs-beta). To set
who can call them, set `defaultPermission` on that namespace, and declare it with `files: []` if your
config does not have it. Without a default, anonymous callers can call generated resolvers in v2, but
not in v3, like regular resolvers with no permission declared. `tailor upgrade` to v3 adds a default
only to the namespaces your config declares, so declare the others with
`defaultPermission: "allowAnonymous"` before you upgrade if anonymous callers must keep access.
Generating into an external resolver namespace or duplicating a resolver name within a namespace
fails the build.

For example, a namespace hook can return a query using `t` field builders:

```typescript
onTailorDBNamespaceLoaded() {
  return {
    resolvers: [{
      name: "greet",
      operation: "query",
      inputFields: { name: t.string() },
      outputFields: { message: t.string() },
      body: 'return { message: `Hello, ${context.input.name}!` };',
    }],
  };
}
```

The `body` string contains JavaScript statements with access to `context.input`, `context.caller`,
`context.invoker`, and `context.env`. It can use `await` and platform globals, but cannot capture
plugin-local variables. Embed configuration values as literals with `JSON.stringify` when building
the string. Field validators must also be self-contained: they can use their arguments and standard
JavaScript globals, and references to other names are rejected during generation. Input validation and date conversion follow the same rules as regular
resolvers. Invalid field definitions or JavaScript syntax fail the build with the plugin and namespace
identified in the error.

Tables in `tables` are validated as complete TailorDB table definitions before registration.
Fields in `extends.fields` are validated as part of the resulting source table. You can return a
table builder directly or a structural copy such as `{ ...db.table(...) }`; a copy is accepted as
long as it retains valid table schema properties. Malformed output stops the build with an error
that identifies the plugin and relevant table output, without partially registering tables from
that source table's plugin processing.

**Use cases**:

- Generate derived tables (e.g., archive tables, history tables) from user-defined tables
- Add fields to existing tables (e.g., `deletedAt` for soft delete)
- Generate executors triggered by record events on the source table

Executor names are unique across the workspace, and several namespaces can define a table with the same name, so put the namespace in the names of an executor generated per table: the `name` the hook returns, which names the generated file, and the `name` the executor module passes to `createExecutor()`. Pass `namespace` to the record trigger of such an executor too, so `deploy` subscribes it to the source table of its own namespace.

```typescript
onTableLoaded(context) {
  const { table, tableConfig, namespace } = context;
  return {
    tables: { archive: db.table(`Deleted${table.name}`, { ... }) },
    extends: { fields: { deletedAt: db.datetime({ optional: true }) } },
    executors: [{ name: `${namespace}-${table.name}-on-delete`, resolve: async () => await import("./on-delete"), context: { sourceTable: table, namespace } }],
  };
},
```

### onTailorDBNamespaceLoaded

**Trigger**: Called once for each TailorDB namespace (each key under `db` in your config), except external namespaces. Use it for output that does not derive from a specific table.

`onNamespaceLoaded` is the deprecated former name of this hook. Plugins that still define it keep working until the next major version, but a plugin that defines both names fails to load.

**Context** (`TailorDBNamespaceLoadedContext`):

| Field          | Type           | Description                                |
| -------------- | -------------- | ------------------------------------------ |
| `pluginConfig` | `PluginConfig` | Plugin-level config from `definePlugins()` |
| `namespace`    | `string`       | Target TailorDB namespace                  |

**Returns** (`PluginOutput`):

Same as `TablePluginOutput` but without `extends` (this hook has no source table to extend).

Tables in `tables` undergo the same validation and support structural copies. If any returned
table is malformed, the build stops before namespace-generated tables are registered and the
error identifies the plugin and relevant table output.

**Use cases**:

- Generate tables that don't derive from a specific user table (e.g., audit log, settings table)

```typescript
onTailorDBNamespaceLoaded(context) {
  return {
    tables: { auditLog: db.table("AuditLog", { action: db.string(), ... }) },
  };
},
```

### onTailorDBReady

**Trigger**: Called once after all TailorDB tables are loaded and auth is resolved.

**Context** (`TailorDBReadyContext`):

| Field          | Type                                 | Description                                                                                                           |
| -------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `tailordb`     | `TailorDBNamespaceData[]`            | All namespaces with tables, source info, and plugin attachments                                                       |
| `auths`        | `Record<string, GeneratorAuthInput>` | Every Auth service of the config (machine users, OAuth2 clients, etc.), keyed by its name                             |
| `auth`         | `GeneratorAuthInput?`                | Deprecated: use `auths`. The only Auth service; with several, reading it throws and a `{ ...ctx }` copy leaves it out |
| `baseDir`      | `string`                             | Output directory for generated files                                                                                  |
| `configPath`   | `string`                             | Path to `tailor.config.ts`                                                                                            |
| `pluginConfig` | `PluginConfig`                       | Plugin-level config from `definePlugins()`                                                                            |

`TailorDBNamespaceData` contains:

| Field               | Type                                       | Description                           |
| ------------------- | ------------------------------------------ | ------------------------------------- |
| `namespace`         | `string`                                   | Namespace name                        |
| `tables`            | `Record<string, TailorDBType>`             | All finalized tables in the namespace |
| `sourceInfo`        | `ReadonlyMap<string, TypeSourceInfoEntry>` | Source file info for each table       |
| `pluginAttachments` | `ReadonlyMap<string, PluginAttachment[]>`  | Plugin configs attached to each table |

**Returns** (`GeneratorResult`):

| Field    | Type                                      | Description              |
| -------- | ----------------------------------------- | ------------------------ |
| `files`  | `Array<{ path, content, skipIfExists? }>` | Files to write to disk   |
| `errors` | `string[]?`                               | Error messages to report |

**Use cases**:

- Generate table definitions (e.g., Kysely types, enum constants)
- Generate seed data scaffolding from table schemas
- Generate table lists or metadata files

```typescript
onTailorDBReady(ctx) {
  const allTables = ctx.tailordb.flatMap((ns) =>
    Object.values(ns.tables).map((table) => table.name),
  );
  return {
    files: [{ path: `${ctx.baseDir}/tables.ts`, content: `export const tables = ${JSON.stringify(allTables)};\n` }],
  };
},
```

### onResolverReady

**Trigger**: Called once after all resolvers are loaded, for plugins that do not implement `onExecutorReady`.

**Context** (`ResolverReadyContext`):

All fields from `TailorDBReadyContext`, plus:

| Field       | Type                      | Description                         |
| ----------- | ------------------------- | ----------------------------------- |
| `resolvers` | `ResolverNamespaceData[]` | All namespaces with their resolvers |

`ResolverNamespaceData` contains:

| Field       | Type                       | Description                    |
| ----------- | -------------------------- | ------------------------------ |
| `namespace` | `string`                   | Namespace name                 |
| `resolvers` | `Record<string, Resolver>` | All resolvers in the namespace |

**Returns**: `GeneratorResult` (same as `onTailorDBReady`)

**Use cases**:

- Generate API client code from resolver definitions
- Generate documentation that includes resolver endpoints

```typescript
onResolverReady(ctx) {
  const resolverNames = ctx.resolvers.flatMap((ns) =>
    Object.values(ns.resolvers).map((r) => r.name),
  );
  return {
    files: [{ path: `${ctx.baseDir}/api.ts`, content: generateApiClient(resolverNames) }],
  };
},
```

### onExecutorReady

**Trigger**: Called once after all executors are loaded.

**Context** (`ExecutorReadyContext`):

All fields from `ResolverReadyContext`, plus:

| Field       | Type                       | Description                            |
| ----------- | -------------------------- | -------------------------------------- |
| `executors` | `Record<string, Executor>` | All executors (keyed by executor name) |

**Returns**: `GeneratorResult` (same as `onTailorDBReady`)

**Use cases**:

- Generate dashboards or reports that need the full application topology
- Generate configuration files that reference all services

```typescript
onExecutorReady(ctx) {
  const summary = {
    tables: ctx.tailordb.flatMap((ns) => Object.keys(ns.tables)),
    resolvers: ctx.resolvers.flatMap((ns) => Object.keys(ns.resolvers)),
    executors: Object.keys(ctx.executors),
  };
  return {
    files: [{ path: `${ctx.baseDir}/app-summary.json`, content: JSON.stringify(summary, null, 2) }],
  };
},
```

### onDeployed

Runs once after every application in the deploy has been applied, including when
there are no resource changes. Hooks run sequentially in config order, then in
`definePlugins()` registration order. No `importPath` or table attachment is required.

`ctx.applications` lists every application in the deploy, including those of other
configs in a multi-config deploy, with its ID, URL, domain, AI Gateway URLs, static
websites, and public OAuth client IDs. An application's `id` is the `id` from
`defineConfig()` and is `undefined` when the config has none. OAuth client secrets
are never included. `ctx.staticWebsites` holds the static websites of the
registering config. `ctx.application`, the registering application, is deprecated
and will be removed in v3: the registering config's applications are the entries of
`ctx.applications` whose `configPath` equals `ctx.configPath`, and its sites are in
`ctx.staticWebsites`.

`ctx.configPath` is the absolute path of the registering config. `ctx.workspaceId`
and `ctx.pluginConfig` identify the deployment workspace and the plugin's options.
`ctx.profile` is the profile `tailor deploy` ran with (`--profile`), and is absent when
the deploy was run without one.
Use `ctx.logger.info`, `warn`, and `success` for diagnostics; they write to stderr
and preserve deploy's JSON stdout. A hook that writes to stdout itself, such as
with `console.log`, makes `tailor deploy --json` output unparseable.

```typescript
import { definePlugins, type Plugin } from "@tailor-platform/sdk";

const deployedInfo: Plugin = {
  id: "@example/deployed-info",
  description: "Reports the deployed application URL",
  onDeployed(ctx) {
    const urls = ctx.applications
      .filter(({ configPath, url }) => configPath === ctx.configPath && url)
      .map(({ name, url }) => ({ name, url }));
    for (const { name, url } of urls) ctx.logger.success(`Application ${name} ready: ${url}`);
    return { outputs: { urls } };
  },
};

export const plugins = definePlugins(deployedInfo);
```

To publish assets, look up the site with `ctx.staticWebsites[name]`
and await its `publish(dir)` with an absolute directory path. Only websites
declared in the registering config appear there; any other name is `undefined`,
so check the site before publishing. Websites of other configs are listed under
`ctx.applications` with their `name` and `url` only, so a plugin can read their
URLs but cannot publish to them. The result contains `url` and `skippedFiles`; report skipped
files so users can correct files that could not be uploaded.

To run a shell command such as a build, await `ctx.exec(command, { workingDir, env })`.
It rejects when the command exits with a non-zero code. By default the command's
stdout and stderr both go to stderr so `tailor deploy --json` stdout stays parseable;
pass `output: "capture"` to receive them as `stdout` and `stderr` instead, or
`output: "ignore"` to discard them. Under `tailor deploy`, `TAILOR_PLATFORM_WORKSPACE_ID` holds the
ID of the deployed workspace, so the `tailor` commands and the `@tailor-platform/sdk/cli` functions
that a hook runs work on it. To reach another workspace, pass `-w` or `workspaceId`: a profile for
another workspace alone stops them with `PROFILE_WORKSPACE_CONFLICT`. A function called with the
deploy's own `profile` works on the deployed workspace, but a command stops also for that profile
when it is for another workspace than the deployed one, so when `ctx.profile` is set, pass both to a
command: `-p ${ctx.profile} -w ${ctx.workspaceId}`. In a script that passes `workspaceId` or
`profile` to `deploy()`, a function called without either, or with the deploy's own `profile` alone,
works on the deploy's workspace too. The variable keeps the script's value there, so a command, or a
function called with another profile, can work on another workspace without stopping: pass `-w` or
`workspaceId` to them. Pass `profile: ctx.profile` to a function so that it logs in as the deploy
did. Use `ctx.exec` rather than importing `node:child_process` in the plugin: `tailor.config.ts` is
also bundled into functions that run on the Tailor Platform, such as auth hooks, and that bundle
fails when code it keeps uses a Node.js-only module.

A `tailor` command that a hook runs with `ctx.exec` uses the deploy's
[deploy lock](../cli/workspace.md#deploy-lock). A command still running is stopped when a hook
fails, when Ctrl-C, `SIGTERM`, or closing the terminal stops the deploy, or when the deploy loses
that lock; when the hooks finish without a failure, the deploy waits for it. When a command that
the hook does not await fails, the deploy still succeeds, so await every command whose result
matters. Under `tailor deploy`, the programs that the command started are stopped with it, and the command has no
controlling terminal, so it cannot ask questions through `/dev/tty`. In a script that calls
`deploy()`, only the shell that runs the command is stopped, so a program it started can go on.

Return JSON-serializable `outputs` to include a result in `deployedHooks` under
`tailor deploy --json`. Each entry identifies the application and plugin. This
key is omitted when no hook supplies outputs. `outputs` must be a plain object whose
values are only strings, finite numbers, booleans, `null`, arrays, and plain objects;
any other value, such as `undefined`, a function, or a `Date`, fails the hook.
Output values may be typed with an `interface`. The type checker rejects a
`Date`, function, `Map`, or other non-JSON value placed directly in `outputs` or in
an object or array literal, but a `Date` or class instance nested inside an
interface-typed value is caught only when `tailor deploy` runs the hook.

A hook that creates a resource inside a service or vault the config declares, such
as a secret in a declared vault, must put the label `sdk-keep: "true"` on it.
Otherwise the next deploy deletes the resource, because the config does not have
it. A table in a TailorDB namespace with migrations (Beta) is deleted only with
`--no-schema-check`: without it, the next deploy stops with `MIGRATION_REMOTE_DRIFT`
instead. See Resources Managed Outside the Config under
[deploy](../cli/application.md#deploy) for how to add the label and what it protects.

A failed hook stops later hooks with `DEPLOYED_HOOK_FAILED`. The same error is
reported when the deployed information passed to hooks cannot be loaded. Platform
resources have already been applied and are not rolled back. The error lists any hooks
that did not run, with the application each belongs to. Fix the hook and run `tailor deploy` again; hooks run again even
if there are no resource changes.

Hooks do not run during dry-run, build-only, or migration test deployments.
Dry-run lists the pending hooks; with `--json`, they appear under
`pendingDeployedHooks` as `{ application, pluginId }` entries. Calling `deploy()` from the programmatic CLI
API runs hooks under the same conditions as `tailor deploy`.

## Workspace Configs (Beta)

A [`defineWorkspace()` or `defineApp()` config](../workspace.md) declares the services of a whole
workspace, which several applications can share. Plugins registered in it receive:

- In generation-time hooks, every TailorDB namespace of the workspace, including those no
  application lists, and every Auth service in `auths`. Reading the deprecated `auth` throws when
  the workspace has several Auth services.
- In `onDeployed`, every application of the workspace in `ctx.applications`, each with the config's
  path as its `configPath` and no `id`, and every static website of the workspace in
  `ctx.staticWebsites`. Reading the deprecated `ctx.application` throws when the workspace has no
  application or several, and the hook then fails with `DEPLOYED_HOOK_FAILED`.
- In `tailor deploy --json`, `deployedHooks` and `pendingDeployedHooks` entries have no
  `application`.

Resolvers that a definition-time hook returns go to the resolver namespace named after the
TailorDB namespace, as above, but a workspace config does not create that resolver namespace for
them. Declare it under `resolver`; otherwise, `tailor generate` and `tailor deploy` stop with
`PLUGIN_RESOLVER_NAMESPACE_UNDECLARED`. In a `defineWorkspace()` config, also list it in the
`apps` that expose the resolvers: a resolver namespace no application lists is in no GraphQL API.

## Hook Scheduling Rules

Each generation-time hook runs at its own pipeline phase, regardless of what other hooks the same plugin implements:

| Hook              | Runs after       | Data provided                                    |
| ----------------- | ---------------- | ------------------------------------------------ |
| `onTailorDBReady` | TailorDB loaded  | `tailordb` + `auths`                             |
| `onResolverReady` | Resolvers loaded | `tailordb` + `resolvers` + `auths`               |
| `onExecutorReady` | Executors loaded | `tailordb` + `resolvers` + `executors` + `auths` |

A plugin implementing multiple hooks (e.g., both `onTailorDBReady` and `onResolverReady`) will have each hook called at its natural phase. This ensures that files generated by `onTailorDBReady` are available when resolvers are loaded, before `onResolverReady` runs.

A relative `path` in the files a generation-time hook returns is resolved against the directory of `tailor.config.ts`, wherever `tailor generate` is run from. A hook still runs in the directory `tailor generate` is run from, so when it builds paths of its own from a relative path in your plugin's options, such as an import between generated files, resolve that path against `path.dirname(ctx.configPath)` first.

## Import Types

All context and result types are exported from `@tailor-platform/sdk`:

```typescript
import type {
  Plugin,
  PluginTableProcessContext,
  TablePluginOutput,
  PluginOutput,
  TailorDBReadyContext,
  ResolverReadyContext,
  ExecutorReadyContext,
  TailorDBNamespaceData,
  ResolverNamespaceData,
  GeneratorResult,
} from "@tailor-platform/sdk";
```

## Replicating Generated Tables

A plugin cannot call `.replication()` on a table it generates: if it does, commands that load TailorDB tables, such as `tailor generate`, fail with `PLUGIN_TABLE_INVALID`. Those commands leave the source table's `.replication()` out of a generated table that spreads `context.table.metadata`, but when the source table has `.replication()`, a table built from a deep copy of the metadata keeps it and fails with the same error, so remove `replication` from the copy. Users choose which generated tables each replication copies, and which fields, in the replication's [`pluginTables`](../services/tailordb/replication.md#tables-that-plugins-generate). Document the tables your plugin generates and the fields users may want to leave out, such as personal data.

## getGeneratedTable Helper

The SDK provides an async `getGeneratedTable()` helper function to retrieve plugin-generated TailorDB tables. This enables plugins and other tools to work with tables generated by plugins.

```typescript
import { join } from "node:path";
import { getGeneratedTable } from "@tailor-platform/sdk/plugin";
import { customer } from "./tailordb/customer";

const configPath = join(import.meta.dirname, "./tailor.config.ts");

// Table-attached plugin
const DeletedCustomer = await getGeneratedTable(
  configPath,
  "@example/soft-delete",
  customer,
  "archive",
);

// Table generated by onTailorDBNamespaceLoaded (pass null as sourceTable)
const AuditLog = await getGeneratedTable(configPath, "@example/audit-log", null, "auditLog");
```

**Parameters:**

- `configPath`: Path to `tailor.config.ts` (absolute or relative to cwd)
- `pluginId`: The plugin's unique identifier (e.g., `"@example/soft-delete"`)
- `sourceTable`: The TailorDB table that the plugin is attached to (`null` for tables generated by `onTailorDBNamespaceLoaded`)
- `kind`: The generated table kind (e.g., `"archive"`, `"auditLog"`)
- `namespace` (optional): The TailorDB namespace to generate the table for. Pass it when several namespaces have the table

**How it works:**

1. Loads and caches the config from the given path
2. Finds the plugin by ID from `definePlugins()` exports
3. Uses the given namespace, or resolves it from the config
4. Calls the plugin's `onTableLoaded()` or `onTailorDBNamespaceLoaded()` method
5. Caches the result to avoid redundant processing
6. Returns the generated table matching the specified kind

## getExtendedTable Helper

A table that plugins are attached to gains the fields those plugins return in `extends.fields`, but only in the table `tailor generate` registers — the object exported from the table's source file stays as written. `getExtendedTable()` returns the table with every plugin-added field applied, so tooling that reads the table at runtime sees the same fields `tailor generate` does.

```typescript
import { join } from "node:path";
import { getExtendedTable } from "@tailor-platform/sdk/plugin";
import { customer } from "./tailordb/customer";

const configPath = join(import.meta.dirname, "./tailor.config.ts");

const extendedCustomer = await getExtendedTable(configPath, customer);
extendedCustomer.fields.deletedAt; // added by a plugin attached with .plugin()
```

**Parameters:**

- `configPath`: Path to `tailor.config.ts` (absolute or relative to cwd)
- `sourceTable`: The TailorDB table as exported from its source file

**How it works:**

1. Returns `sourceTable` itself when no plugin is attached to it
2. Loads and caches the config from the given path
3. Auto-resolves the namespace from config
4. Calls each attached plugin's `onTableLoaded()` in the order of the `.plugin()` calls, each seeing the fields the plugins before it added
5. Caches the result per config path and table
6. Returns a new table with the added fields; `sourceTable` is not changed

The seed schema files `tailor generate` writes for tables with plugins attached use this helper, so `tailor seed validate` checks plugin-added fields like the table's own.

## Examples

### Definition-time Plugin (Soft Delete)

A plugin that adds soft delete functionality via `onTableLoaded`:

```typescript
// plugins/soft-delete/index.ts
import { db } from "@tailor-platform/sdk";
import type { Plugin, PluginTableProcessContext, TablePluginOutput } from "@tailor-platform/sdk";

interface SoftDeleteTableConfig {
  archiveReason?: boolean;
  retentionDays?: number;
}

interface SoftDeletePluginConfig {
  archiveTablePrefix?: string;
  defaultRetentionDays?: number;
  requireTableConfig?: boolean;
}

// Let .plugin() check the config a table passes to this plugin
declare module "@tailor-platform/sdk" {
  interface PluginConfigs<Fields extends string> {
    "@example/soft-delete": SoftDeleteTableConfig;
  }
}

function processSoftDelete(
  context: PluginTableProcessContext<SoftDeleteTableConfig, SoftDeletePluginConfig>,
): TablePluginOutput {
  const { table, tableConfig, pluginConfig, namespace } = context;
  const prefix = pluginConfig?.archiveTablePrefix ?? "Deleted";

  // Generate archive table
  const archiveTable = db
    .table(`${prefix}${table.name}`, {
      originalId: db.uuid().description("ID of the deleted record"),
      originalData: db.string().description("JSON snapshot of deleted record"),
      deletedAt: db.datetime().description("When the record was deleted"),
      deletedBy: db.uuid({ optional: true }).description("User who deleted the record"),
      ...(tableConfig.archiveReason && {
        reason: db.string({ optional: true }).description("Reason for deletion"),
      }),
      ...db.fields.timestamps(),
    })
    .description(`Archive for deleted ${table.name} records`)
    // The executor runs as the user who deleted the record
    .permission({
      create: [[{ record: "deletedBy" }, "=", { user: "id" }]],
      read: [[{ record: "deletedBy" }, "=", { user: "id" }]],
      update: [],
      delete: [],
    })
    .gqlPermission([
      { conditions: [[{ user: "_loggedIn" }, "=", true]], actions: ["read"], permit: true },
    ]);

  // Extend source table with deletedAt field
  const extendFields = {
    deletedAt: db.datetime({ optional: true }).description("Soft delete timestamp"),
  };

  return {
    tables: { archive: archiveTable },
    extends: { fields: extendFields },
    executors: [
      {
        name: `${namespace}-${table.name.toLowerCase()}-on-delete`,
        resolve: async () => await import("./executors/on-delete"),
        context: {
          sourceTable: table,
          archiveTable,
          namespace,
        },
      },
    ],
  };
}

export function softDeletePlugin(
  pluginConfig?: SoftDeletePluginConfig,
): Plugin<SoftDeleteTableConfig, SoftDeletePluginConfig> {
  return {
    id: "@example/soft-delete",
    description: "Adds soft delete with archive functionality",
    importPath: "./plugins/soft-delete",
    pluginConfig,
    tableConfigRequired: (config) => config?.requireTableConfig === true,
    onTableLoaded: processSoftDelete,
  };
}

export default softDeletePlugin();
```

#### Executor with Context

```typescript
// plugins/soft-delete/executors/on-delete.ts
import { createExecutor, recordDeletedTrigger, type TailorAnyDBType } from "@tailor-platform/sdk";
import { createGetDB } from "@tailor-platform/sdk/kysely";
import { withPluginContext, type PluginDBSchema } from "@tailor-platform/sdk/plugin";

const getDB = createGetDB<Record<string, PluginDBSchema>>();

interface SoftDeleteContext {
  sourceTable: TailorAnyDBType;
  archiveTable: TailorAnyDBType;
  namespace: string;
}

export default withPluginContext((ctx: SoftDeleteContext) => {
  const { sourceTable, archiveTable, namespace } = ctx;

  return createExecutor({
    name: `${namespace}-${sourceTable.name.toLowerCase()}-on-delete`,
    description: `Archives deleted ${sourceTable.name} records`,
    trigger: recordDeletedTrigger({ type: sourceTable, namespace }),
    operation: {
      kind: "function",
      body: async ({ oldRecord, actor }) => {
        const db = getDB(namespace);
        await db
          .insertInto(archiveTable.name)
          .values({
            originalId: oldRecord.id,
            originalData: JSON.stringify(oldRecord),
            deletedAt: new Date(),
            deletedBy: actor?.id ?? null,
          })
          .execute();
      },
    },
  });
});
```

#### Usage

```typescript
// tailor.config.ts
import { definePlugins } from "@tailor-platform/sdk";
import { softDeletePlugin } from "./plugins/soft-delete";

export const plugins = definePlugins(
  softDeletePlugin({
    archiveTablePrefix: "Deleted",
    defaultRetentionDays: 90,
  }),
);

// tailordb/customer.ts
import { db } from "@tailor-platform/sdk";

export const customer = db
  .table("Customer", {
    name: db.string(),
    email: db.string(),
    ownerId: db.uuid(),
  })
  .permission({
    create: [[{ record: "ownerId" }, "=", { user: "id" }]],
    read: [[{ record: "ownerId" }, "=", { user: "id" }]],
    update: [
      {
        conditions: [
          [{ oldRecord: "ownerId" }, "=", { user: "id" }],
          [{ newRecord: "ownerId" }, "=", { user: "id" }],
        ],
        permit: true,
      },
    ],
    delete: [[{ record: "ownerId" }, "=", { user: "id" }]],
  })
  .gqlPermission([
    { conditions: [[{ user: "_loggedIn" }, "=", true]], actions: "all", permit: true },
  ])
  .plugin({
    "@example/soft-delete": {
      archiveReason: true,
    },
  });
```

### Generation-only Plugin (Table List)

A plugin that only uses `onTailorDBReady` to generate output files:

```typescript
import type { Plugin, GeneratorResult } from "@tailor-platform/sdk";

const tableListPlugin: Plugin = {
  id: "@example/table-list",
  description: "Generates a list of all TailorDB table names",

  onTailorDBReady(ctx): GeneratorResult {
    const allTables = ctx.tailordb.flatMap((ns) =>
      Object.values(ns.tables).map((table) => ({
        name: table.name,
        fieldCount: Object.keys(table.fields).length,
        namespace: ns.namespace,
      })),
    );
    const content = `// Generated table list\nexport const tables = ${JSON.stringify(allTables, null, 2)} as const;\n`;
    return {
      files: [{ path: `${ctx.baseDir}/tables.ts`, content }],
    };
  },
};
```

### Hybrid Plugin (Definition + Generation)

A plugin that uses both definition-time and generation-time hooks:

```typescript
const plugin: Plugin = {
  id: "@example/hybrid",
  description: "Generates derived tables and produces output files",
  importPath: "./plugins/hybrid",

  // Definition-time: Generate additional tables from attached source tables
  onTableLoaded(context) {
    return { tables: { derived: createDerivedTable(context.table) } };
  },

  // Generation-time: Generate output files from all finalized tables
  onTailorDBReady(ctx) {
    const allTables = ctx.tailordb.flatMap((ns) =>
      Object.values(ns.tables).map((table) => table.name),
    );
    return {
      files: [{ path: `${ctx.baseDir}/output.ts`, content: generateCode(allTables) }],
    };
  },
};
```

## Adding Type Safety

### Plugin-level type safety (TableConfig / PluginConfig)

Use TypeScript type parameters on `Plugin<TableConfig, PluginConfig>` to get type-safe config
in `onTableLoaded` and `onTailorDBNamespaceLoaded` methods:

```typescript
interface MyTableConfig {
  archiveReason?: boolean;
}

interface MyPluginConfig {
  prefix?: string;
}

const plugin: Plugin<MyTableConfig, MyPluginConfig> = {
  id: "@example/my-plugin",
  // ...
  onTableLoaded(context) {
    // context.tableConfig is MyTableConfig
    // context.pluginConfig is MyPluginConfig
  },
};
```

### Per-table `.plugin()` type safety (declaration merging)

To enable type checking when users attach plugins via `.plugin()`, provide a declaration merge
for the `PluginConfigs` interface. Plugin authors should ship this in their package's type definitions:

```typescript
// your-plugin/types.d.ts (shipped with your plugin package)
export {}; // required: a top-level import/export makes this file augment
// the module below instead of replacing its other exports

declare module "@tailor-platform/sdk" {
  interface PluginConfigs<Fields extends string> {
    "@example/soft-delete": {
      archiveReason?: boolean;
      retentionDays?: number;
    };
  }
}
```

The `Fields` type parameter provides field names from the table being configured, enabling field-aware configurations:

```typescript
export {};

declare module "@tailor-platform/sdk" {
  interface PluginConfigs<Fields extends string> {
    "@example/i18n": {
      labels: Partial<Record<Fields, { ja: string; en: string }>>;
    };
  }
}
```

### Injecting fields into the attached table's type (declaration merging)

A plugin that adds fields to a table via `onTableLoaded`'s `extends.fields` (see
[onTableLoaded](#ontableloaded) above) can also make those fields show up on the table's own
static type right away, computed from the literal per-table config passed to `.plugin()`. Provide
a declaration merge for the `PluginFieldExtensions` interface, keyed by the same `id` used in
`PluginConfigs`:

```typescript
// your-plugin/types.d.ts (shipped with your plugin package)
import type { TailorDBField } from "@tailor-platform/sdk";

declare module "@tailor-platform/sdk" {
  interface PluginConfigs<Fields extends string> {
    "@example/lifecycle": {
      transitions: Record<string, { from: readonly string[]; to: string }>;
    };
  }

  interface PluginFieldExtensions<Fields extends string, Config> {
    "@example/lifecycle": Config extends {
      transitions: infer T extends Record<string, { from: readonly string[]; to: string }>;
    }
      ? {
          status: TailorDBField<
            { type: "enum"; array: false },
            T[keyof T]["from"][number] | T[keyof T]["to"]
          >;
        }
      : never;
  }
}
```

With this in place, the table returned by `.plugin()` already has the derived field. The status enum
includes every state that appears anywhere in `transitions` — both a `from` state that a transition
never produces (like the initial `"PENDING"` below) and every `to` state:

```typescript
import { db } from "@tailor-platform/sdk";

const approvalRequest = db.table("ApprovalRequest", { title: db.string() }).plugin({
  "@example/lifecycle": {
    transitions: {
      approve: { from: ["PENDING"], to: "APPROVED" },
      reject: { from: ["PENDING"], to: "REJECTED" },
    },
  },
});
// approvalRequest's type now includes status: "PENDING" | "APPROVED" | "REJECTED"
```

The type registered in `PluginFieldExtensions` must describe only the fields being added — it is
merged into the table's existing fields, not a replacement for them. A field name that collides
with an existing field, with a file key declared via `.files()`, or with a field injected by
another plugin attached in the same `.plugin()` call, is a type error at the call site — regardless
of whether `.files()` or `.plugin()` was called first. `tailor generate` also rejects the same
collision at runtime, as a backstop for any case a table's static type doesn't otherwise catch.

This only affects the table's static type. The corresponding field exists on the table's
generated schema, and on the table `tailor generate` registers, only once `extends.fields` is
applied; the table object exported from the source file never gains it. Reading an injected field
directly off that object (`table.fields.status`) returns `undefined`, and `pickFields(["status"])`
throws — call these only with the table's originally declared fields, or load the table with
[`getExtendedTable()`](#getextendedtable-helper) first.

To keep the declared type and the runtime implementation in sync, give `Plugin`'s optional third
type parameter the same shape and use it inside `onTableLoaded`:

```typescript
import { db, type Plugin, type TailorDBField } from "@tailor-platform/sdk";

const lifecyclePlugin: Plugin<
  LifecycleTableConfig,
  LifecyclePluginConfig,
  { status: TailorDBField<{ type: "enum"; array: false }, "PENDING" | "APPROVED" | "REJECTED"> }
> = {
  id: "@example/lifecycle",
  description: "Derives a status field from a transitions map",
  onTableLoaded(context) {
    return { extends: { fields: { status: db.enum(["PENDING", "APPROVED", "REJECTED"]) } } };
  },
};
```

### Resolving plugin-level config from a `Plugin[]` array (declaration merging)

`PluginConfig` is already available inside your own plugin's hooks via `context.pluginConfig`.
If other code instead needs to look up your plugin's config from a `Plugin[]` array by `id` —
without importing your plugin's config type — register it on the `PluginConfigRegistry`
interface. Plugin authors should ship this in their package's type definitions:

```typescript
// your-plugin/types.d.ts (shipped with your plugin package)
export {}; // required: a top-level import/export makes this file augment
// the module below instead of replacing its other exports

declare module "@tailor-platform/sdk/plugin" {
  interface PluginConfigRegistry {
    "@example/soft-delete": {
      archiveTablePrefix?: string;
    };
  }
}
```

This only registers the type; it does not provide a function to read it. Callers resolve a
registered config from `Plugin[]` using the public `Plugin` and `PluginConfigRegistry` types:

```typescript
import type { Plugin } from "@tailor-platform/sdk";
import type { PluginConfigRegistry } from "@tailor-platform/sdk/plugin";

function resolvePluginConfig<Id extends keyof PluginConfigRegistry>(
  plugins: readonly Plugin[],
  id: Id,
): PluginConfigRegistry[Id] | undefined {
  return plugins.find((p) => p.id === id)?.pluginConfig as PluginConfigRegistry[Id] | undefined;
}
```

An `id` that isn't registered fails to compile, instead of silently resolving to `unknown`.
