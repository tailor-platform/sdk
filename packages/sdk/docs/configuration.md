---
description: "Configure your application in tailor.config.ts, including application settings, services, bundling, auth, static websites, secrets, environment variables, workflows, plugins, and type definitions."
---

# Configuration

The SDK uses TypeScript for configuration files. By default, CLI commands use the nearest `tailor.config.ts`, looking in the current directory and then in each parent directory, so they also work from a subdirectory of your project. You can specify a different path using the `--config` option or the `TAILOR_CONFIG_PATH` environment variable.

For service-specific documentation, see:

- [TailorDB](./services/tailordb/index.md) - Database schema definition
- [Resolver](./services/resolver.md) - Custom GraphQL resolvers
- [Executor](./services/executor.md) - Event-driven handlers
- [Workflow](./services/workflow.md) - Job orchestration
- [Auth](./services/auth.md) - Authentication and authorization
- [IdP](./services/idp.md) - Built-in identity provider
- [Static Website](./services/staticwebsite.md) - Static file hosting
- [Secret Manager](./services/secret.md) - Secure credential storage

To deploy the same config to multiple workspaces with per-environment values, see [Multi-Environment Configuration](./multi-environment.md).

This page describes `defineConfig()`, which defines one application and its services. To declare every service of a workspace and the applications that expose them in one file, use `defineWorkspace()`, or `defineApp()` for a single application; see [Workspace Configuration](./workspace.md) (Beta). The settings below take the same values there unless that page says otherwise.

### Application Settings

```typescript
import { defineConfig } from "@tailor-platform/sdk";

export default defineConfig({
  name: "my-app",
  cors: ["https://example.com"],
  allowedIpAddresses: ["192.168.1.0/24"],
  disableIntrospection: false,
  metadata: { "erp-kit-version": "v1-2-3" },
  buildOptions: {
    logLevel: process.env.TAILOR_APP_LOG_LEVEL ?? "DEBUG",
  },
});
```

**Name**: Set the application name: 3 to 30 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit, such as `my-app`. Every command that loads the config stops at any other name with `CONFIG_INVALID`. A `defineApp()` or `defineWorkspace()` name may also start with a digit (see [Workspace Configuration](./workspace.md)).

**Id (auto-managed)**: A stable identifier used to recognize resources managed by the SDK across renames. The SDK assigns it on the first local `deploy` and keeps it under version control for you; do not edit it by hand.

- Projects that use [`tailor setup`](./github-actions.md#app-id) keep the id in `.github/tailor.lock`, under `appIds`, keyed by the config file's path. `tailor.config.ts` itself carries no id, so a config copied inside the repository gets its own id, and configs that re-export another file work as well.
- Other projects get an `id: "<uuid>"` field written into the `defineConfig({...})` call. Delete it only if you want the SDK to assign a new id on the next `deploy` — typically when `tailor.config.ts` was copied from another project and the new application should not share the original's id. Writing the field requires `defineConfig({...})` to be called with an inline object literal: if the argument is a separate variable (e.g. `defineConfig(config)`), or if `tailor.config.ts` re-exports a config from another file, add the `id` field manually to the file that contains the actual `defineConfig({...})` object literal.

When a project starts using `tailor setup`, the next local `deploy` or `setup` moves the id from `tailor.config.ts` into the lock and removes it from the config. `AppConfig.id` stays supported: a config `id` that agrees with the lock is accepted (a local `deploy` moves it into the lock; `deploy --dry-run`, `remove`, and CI remind you to remove it), and one that disagrees stops the command so you can decide which value to keep.

**CORS**: Specify CORS settings as an array. You can also include Static Website URL references (e.g. `website.url`) in this array; see [Static Website](./services/staticwebsite.md).

**Allowed IP Addresses**: Specify IP addresses allowed to access the application in CIDR format.

**Disable Introspection**: Disable GraphQL introspection. Default is `false`.

**Metadata**: Extra labels written to the deployed application's metadata on `deploy`, alongside the labels the SDK writes itself. Use it to record information that tooling reads back from the platform, such as the version of a framework the config is generated from. Keys must match `^[a-z][a-z0-9_-]{0,62}$` and must not start with `sdk-`; values must be empty or match the same pattern, so a version like `1.2.3` is written as `v1-2-3`. For example:

```typescript
const erpKitVersion = "1.2.3";

export default defineConfig({
  name: "my-app",
  metadata: { "erp-kit-version": `v${erpKitVersion.replace(/\./g, "-")}` },
});
```

Entries are only added or overwritten. An entry removed from the config keeps its last deployed value on the platform, and labels the config does not name are left untouched. The platform limits how many labels one application can hold, and those retained labels count towards that limit. The limit is checked when `deploy` writes the labels, so `deploy --dry-run` does not report it. When the labels exceed it, `deploy` applies the rest of its changes, runs plugins' `onDeployed` hooks, and then fails with `DEPLOY_LABEL_LIMIT_EXCEEDED`. It still writes the SDK's own labels without the `metadata` entries and names the entries it did not write; remove some of them from `metadata`, or delete labels the application no longer needs, and deploy again. When the labels already stored leave no room even for the SDK's own labels, it writes none; delete labels the application no longer needs first. The labels are written when the application itself is deployed, so a config without an application (see the end of [Application Settings](#application-settings)) has nothing to carry them.

**Build Options**: `buildOptions` groups the settings that control how resolvers, executors, workflow jobs, and other functions are bundled: `logLevel` (below), `inlineSourcemap` (whether bundled functions embed an inline sourcemap for readable error stack traces; default `true`), `inlineSourcemapDependencySources` and `inlineSourcemapProjectSources` (below), `allowedRuntimeGlobals` (see [Node-only globals](#node-only-globals)), and `treeshake` (see [Removing unused code](#removing-unused-code)). The top-level `logLevel` and `inlineSourcemap` fields still work but are deprecated; `tailor upgrade` moves them into `buildOptions`. Setting the same option both at the top level and in `buildOptions` is rejected.

**Sourcemap Sources** (`buildOptions.inlineSourcemapDependencySources`): Whether the inline sourcemap embeds the source text of installed packages, that is, everything under `node_modules`. The default is `false`: only your own source files are embedded, which makes bundled functions much smaller. Error positions in stack traces resolve to the same files and lines either way. With the default, `tailor function run` and `tailor function logs` show the code snippet for a frame inside an installed package from the package's file on your machine, so the snippet is missing when that file is not installed locally (for `tailor function logs`, run it from the project directory you deployed from). Set it to `true` to embed the source text of installed packages as well, or to a list of package names such as `["kysely", "@scope/lib"]` to embed only those packages. A listed package's own dependencies are not embedded unless they are listed too. Files under `node_modules` that belong to no package, such as a generated client in `node_modules/.prisma`, are embedded only when the option is `true`. It has no effect when `inlineSourcemap` is `false`.

```typescript
export default defineConfig({
  name: "my-app",
  buildOptions: {
    inlineSourcemapDependencySources: true,
  },
});
```

This is a bundle-time setting. It affects newly bundled deployments; already deployed functions keep the sourcemap they were deployed with until they are redeployed.

**Project Sourcemap Sources** (`buildOptions.inlineSourcemapProjectSources`): Which of your own source files embed their text in the inline sourcemap. By default all of them do, except the generated files described below. `include` and `exclude` are globs relative to the directory containing your config file, written without a leading `./` (a `./` prefix is ignored). Only files matching `include` (all files when omitted) and not matching `exclude` keep their text. `**` does not match a dot-directory such as `src/.cache`. Files under `node_modules` are controlled by `inlineSourcemapDependencySources` instead. In deployed functions, the files that `kyselyTypePlugin` (`distPath`) and `enumConstantsPlugin` of the same config generate are left out of the sourcemap even when `include` matches them, so a table change that rewrites those files does not update a function whose bundled code stays the same. Error positions in every other file still resolve to the original files and lines, but `tailor function run` shows no code snippet for a frame in a file whose text is left out. It has no effect when `inlineSourcemap` is `false`.

```typescript
export default defineConfig({
  name: "my-app",
  buildOptions: {
    inlineSourcemapProjectSources: { exclude: ["src/vendor/**"] },
  },
});
```

**Log Level** (`buildOptions.logLevel`): Controls which `console.*` and `logger.*` (from `@tailor-platform/sdk/runtime`) calls are kept when deployment functions are bundled. Supported values are `"DEBUG"`, `"INFO"`, `"WARN"`, `"ERROR"`, and `"SILENT"`. The default is `"DEBUG"` and keeps all calls. `console.log` is treated as a DEBUG-level call (matching the platform's OpenTelemetry severity mapping), so it is dropped at `"INFO"` and above, alongside `console.debug` and `logger.debug`. `logger.setAttributes` has no severity and is never dropped, regardless of `logLevel`. For production deployments, use `"WARN"` to keep warn/error calls while dropping debug, log, and info calls:

```typescript
export default defineConfig({
  name: "my-app",
  buildOptions: {
    logLevel: process.env.TAILOR_APP_LOG_LEVEL ?? "DEBUG",
  },
});
```

This is a bundle-time setting. Changing `TAILOR_APP_LOG_LEVEL` affects newly bundled deployments; already deployed functions must be redeployed.

Only `logger.*` calls made through the SDK's `logger` wrapper (from `@tailor-platform/sdk/runtime` or its `@tailor-platform/sdk/runtime/logger` subpath), or written as `globalThis.tailor.logger.*`, are covered. Other equivalent forms — such as the bare `tailor.logger.*` global or `self.tailor.logger.*` — are not affected by `logLevel`.

**Date Representation** (`defaultDateRepresentation`): Sets the value representation of `t.date()`, `t.datetime()`, and `t.time()` fields that omit `as`. With `"temporal"`, those fields carry `Temporal.PlainDate`, `Temporal.Instant`, and `Temporal.PlainTime` values instead of strings, so a project that uses Temporal everywhere does not have to repeat `as: "temporal"` on every field; with `"date"`, they carry `Date` values, as `as: "date"` gives them. A field's own `as` still wins, including `as: "string"`. Run `tailor generate` after changing the setting so `tailor.d.ts` updates the field types.

```typescript
export default defineConfig({
  name: "my-app",
  defaultDateRepresentation: "temporal",
});
```

The default applies wherever the SDK parses or serializes `t` fields on your behalf: resolver input and output in deployed functions and in `tailor function run`, `.parse()` and `parseDateFields` inside any bundled function (resolvers, executors, workflow jobs, auth hooks, TailorDB hooks and validators, migration scripts), and the [`tailor-runtime` Vitest environment](./testing.md#loading-secrets-from-config) when `tailorRuntime({ config })` points at the config. It does not apply to `db.*` fields, or to `t` fields parsed outside those places, such as a plain Node.js script or a module that runs while `tailor.config.ts` itself is being loaded; there the fields keep string values. A migration script keeps the representation that was in effect when it was generated, recorded in its `diff.json`, so changing the setting later does not alter migrations a new workspace has yet to run. That record covers the values at run time only; the TypeScript types of `t` fields follow the current `tailor.d.ts` everywhere, so a `t` date field declared inside a migration script should set `as` explicitly to keep its type and its values aligned after the setting changes.

The setting is per `tailor.config.ts`, but the field types are declared through `tailor.d.ts`, which TypeScript merges across every file in a program. If one `tsconfig.json` includes the `tailor.d.ts` of several applications, they must agree on `defaultDateRepresentation`. When they differ, `t.date()`, `t.datetime()`, and `t.time()` called without `as` fail to type-check in that program until the configs are aligned or each application gets its own `tsconfig.json`.

**Decimal Representation** (`defaultDecimalRepresentation`): Sets the value representation of `t.decimal()` fields that omit `as`. With `"decimal"`, those fields carry [`Decimal`](https://mikemcl.github.io/decimal.js/) values from decimal.js instead of strings, so a project that uses `Decimal` everywhere does not have to repeat `as: "decimal"` on every field. A field's own `as` still wins, including `as: "string"`. The setting applies to the `t` fields of resolvers, executors, workflows, and auth hooks; TailorDB fields are not affected. Run `tailor generate` after changing the setting so `tailor.d.ts` updates the field types.

```typescript
export default defineConfig({
  name: "my-app",
  defaultDecimalRepresentation: "decimal",
});
```

As with `defaultDateRepresentation`, one `tsconfig.json` that includes the `tailor.d.ts` of several applications requires them to agree on `defaultDecimalRepresentation`. When they differ, `t.decimal()` called without `as` fails to type-check in that program until the configs are aligned or each application gets its own `tsconfig.json`.

**Maintenance Mode** (`maintenanceMode`, Beta): Whether `deploy` restricts the TailorDB namespaces it migrates while it applies pending migrations: `"migration"` (the default) restricts them until the migrations complete, `"deploy"` until the whole deploy completes, and `false` does not restrict them. See [Maintenance mode](./services/tailordb/migration-operations.md#maintenance-mode) for what is restricted and what concurrent requests can observe without it.

```typescript
export default defineConfig({
  name: "my-app",
  maintenanceMode: "migration",
});
```

`deploy` creates the application only when the config defines or references at least one TailorDB namespace, resolver namespace, IdP, or Auth service. A config with none of them has no application, so its CORS, allowed IP addresses, introspection setting, metadata, and HTTP adapters are not deployed. When a config drops the last of them, `deploy` asks for [confirmation](./cli/application.md#deploy) and deletes the application an earlier deploy created, together with any labels other tools added to it, unless the application has the `sdk-keep` label (see Resources Managed Outside the Config under [deploy](./cli/application.md#deploy)). If an executor's `graphql` operation still targets the application, including one in the same config that sets no `appName`, `deploy` stops with `SERVICE_IN_USE` instead, so keep one of them or remove that executor. Once the application is deleted, adding one back recreates it at the same URL. In a [`defineWorkspace()` config](./workspace.md#services-and-applications), an application that lists no service is rejected instead.

### Type Definitions Without `tailor generate` (Beta)

<a id="type-definitions-without-tailor-generate"></a>

> [!WARNING]
> The content mapper is a **beta** feature. It needs TypeScript 7.1 or later, and its behavior may change in a future release.

`tailor generate` and `tailor deploy` write `tailor.d.ts`, which declares the names and values your config defines (`Env`, `Attributes`, `MachineUserName`, `IdpName`, and so on) so your code is checked and autocompleted against them. With TypeScript 7.1 or later, TypeScript can read them from `tailor.config.ts` itself, so they are current without running either command.

Add the SDK as a content mapper for `.tailor` files in `tsconfig.json`:

```json
{
  "contentMappers": [{ "package": "@tailor-platform/sdk", "extensions": [".tailor"] }]
}
```

Run `tsc` with `--runExternalCode`. TypeScript then runs your `tailor.config.ts` and the files it imports each time it checks the project, the same code `tailor generate` loads; without the flag it reports error TS18068 instead. Enable it only for projects whose code you trust, and the same goes for VS Code, where TypeScript runs the mapper only after you trust the folder and grant the content mapper its permissions. You do not create or import any `.tailor` file; the SDK ships the one TypeScript reads.

Once `tsconfig.json` enables the mapper, `tailor generate` and `tailor deploy` stop writing `tailor.d.ts`, and warn when an old copy remains. They check only that `tsconfig.json` lists the mapper, not that TypeScript runs it, and TypeScript older than 7.1 ignores `contentMappers`. With such a version the names are no longer declared. `MachineUserName` is any string and `env` accepts any key, so a misspelled machine user or `env` key raises no error. Code that TypeScript 7.1 accepts fails to type-check instead, such as code that reads an `env` value as a `string` (every value is `string | number | boolean`) or uses a `{ user: "<attribute>" }` permission condition. Use TypeScript 7.1 or later wherever the mapper is enabled, in your editor too. Delete the old copy: while the file remains, TypeScript merges it with what it reads from `tailor.config.ts`, so a name you removed from the config (a machine user you deleted, for example) is still accepted.

Every TypeScript project that uses these names must enable the mapper. A project in the same repository that keeps reading `tailor.d.ts` without the mapper is not supported: the commands no longer update the file, so it goes stale.

The commands read the `tsconfig.json` that applies to `tailor.config.ts`: the nearest one that includes the file, following `extends`, so a base config shared by a monorepo's packages works. When a `tsconfig.json` only lists `references`, they use the referenced project that includes `tailor.config.ts`, so put `contentMappers` in that project's tsconfig. The mapper looks for `tailor.config.ts` upward from the directory of that tsconfig, so the commands stop writing `tailor.d.ts` only when that search finds this very file: a tsconfig at a monorepo's root that merely includes `packages/app/tailor.config.ts`, or a config with another name passed to `--config`, does not count, and they keep writing `tailor.d.ts` (put the tsconfig that enables the mapper in the package, next to its config). If you set `TAILOR_DTS_PATH`, they write the file there regardless.

To start from a project that enables the mapper, run `npm create @tailor-platform/sdk -- --template content-mapper <name>`.

### Service Configuration

Specify glob patterns to load service files:

```typescript
export default defineConfig({
  db: {
    "my-db": {
      files: ["db/**/*.ts", "!db/**/*.draft.ts"],
    },
  },
  resolver: {
    "my-resolver": {
      files: ["resolver/**/*.ts"],
      defaultPermission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
    },
  },
  executor: {
    files: ["executors/**/*.ts"],
  },
  workflow: {
    files: ["workflows/**/*.ts"],
  },
});
```

**files**: Glob patterns to match files. Required. A pattern starting with `!` excludes the files it matches. For each file, the last pattern that matches it decides, so a later pattern can include an excluded file again:

```typescript
files: ["executors/**/*.ts", "!executors/internal/**", "executors/internal/keep.ts"],
```

To exclude a directory, match the files in it (`!executors/internal/**`); `!executors/internal` excludes nothing.

Test files (`**/*.test.ts` and `**/*.spec.ts`) are excluded by default, in any directory: a pattern that does not end in `.test.ts` or `.spec.ts` matches no test files. To include test files, add patterns ending in `.test.ts` or `.spec.ts`, anywhere in `files`:

```typescript
files: ["executors/**/*.ts", "executors/**/*.test.ts"],
```

Only the pattern text counts: `e2e/*.{test,spec}.ts` does not end in `.test.ts` or `.spec.ts`, so it matches no test files; write `e2e/*.test.ts` and `e2e/*.spec.ts` instead.

In v3, test files are no longer excluded by default, so a pattern such as `executors/**/*.ts` also loads `executors/run.test.ts`. To keep test files out in both versions, end `files` with `"!**/*.test.ts"` and `"!**/*.spec.ts"`, and add the same patterns for each directory outside the config's own that `files` names, such as `"!../shared/**/*.test.ts"`. When you upgrade to v3, `tailor upgrade` adds the first two to `defineConfig()` configs, and reports the services that need the others or whose `files` it cannot read; in a config that uses `defineApp()` or `defineWorkspace()`, add them yourself.

**ignores** (deprecated): Glob patterns to exclude files. Optional. Write `!` patterns in `files` instead; `ignores` is removed in v3, and `tailor upgrade` moves its patterns into `files`. Specifying `ignores` replaces the default test-file exclusion, so `ignores: []` includes test files. `ignores` applies after `files`, so no `files` pattern includes the files it excludes.

**defaultPermission** (resolver namespaces only): Access requirement applied to every resolver in the namespace that declares no `permission` of its own. Optional, and takes the same values as a resolver's own `permission`, except that it cannot use an `input` operand. A resolver with neither can be called by anyone in v2; in v3, callers who are not logged in cannot call it. See [Namespace-wide default](./services/resolver.md#namespace-wide-default-defaultpermission).

**Pattern resolution**: `files` patterns, `!` patterns included, and `ignores` patterns are resolved relative to the directory of the `tailor.config.ts` file that declares them, not the directory you run the command from. This matters when deploying [multiple configs](./cli/application.md#deploy) together — each config's patterns only match files under its own directory. If a config's _relative_ patterns match nothing under its own directory, the SDK falls back to resolving them from the directory you ran the command from and logs a warning (this fallback doesn't apply to already-absolute patterns, since their resolution can't change). Update such patterns to be relative to the config's own directory — this fallback is removed in v3, and `tailor upgrade` rewrites string-literal patterns that match from the project directory it runs on (`--path`, the current directory by default).

**Names**: The keys of `db` and `resolver` name the TailorDB and resolver namespaces, `external` ones included. These keys, the names of Auth services, IdPs, static websites, executors, workflows, and workflow jobs, and the names of an Auth service's identity provider, machine users, and connections must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit, such as `main-db`. The same rule applies to OAuth2 client, IdP client, secret vault, secret, and HTTP adapter names. `tailor deploy` stops at any other name and reports where it is defined; other commands, such as `tailor generate`, stop at such a name only when they check it.

### Bundling

Resolvers, executors, workflow jobs, auth hooks, HTTP adapters, TailorDB hooks and validators, functions, seeds, queries, and migration scripts are all bundled before running locally or deploying. Bundling honors `compilerOptions.paths` aliases declared in a `tsconfig.json`, resolved against the importing file's own nearest `tsconfig.json` (the first one found walking up from that file's directory, following its `extends` chain) — so a path alias works the same whether it is imported directly or through another aliased import.

An import that cannot be resolved fails the command instead of shipping a broken bundle, naming the specifier, the importing file, and the tsconfig the build used:

```
Error [UNRESOLVED_IMPORT]: Could not resolve "@lib/missing" imported from "/path/to/resolver.ts".
  Suggestion: Check that each import path is correct, and that a `compilerOptions.paths`
  entry covering it is declared in the importing file's own tsconfig.json or an ancestor.
  The build used "/path/to/tsconfig.json".
```

If the unresolved specifier is a Node.js built-in (e.g. `fs`, `crypto`, `path`), the suggestion explains that it is not available in the Tailor Platform runtime and, where one exists, names a Web-standard replacement (e.g. the Fetch API instead of `http`/`https`). A TailorDB hook or validator that uses one gets the `tailordbScriptNamesUnavailable` warning instead, and an executor callback outside `body`, when the operation is not `function` or `jobFunction`, the `executorCallbackNamesUnavailable` warning.

A built-in fails the command only when the built function still imports it. Bundling [removes unused code](#removing-unused-code) together with its imports, except in a CommonJS package and in code that runs when a module loads. An HTTP adapter fails on any import of a built-in.

#### Node-only globals

The Tailor Platform runtime does not define Node-only globals such as `process`, `Buffer`, or `require`. When a bundled resolver, executor, workflow job, or auth before-login hook references one, the build fails with `FORBIDDEN_RUNTIME_GLOBAL`, naming the global and where it is referenced: the file in your own code, or the installed package (code under `node_modules`). A reference behind a `typeof` check, such as `if (typeof process !== "undefined") { ... }`, is not reported. An executor is checked when its operation is `function` or `jobFunction`; for the `condition`, `url`, and other callbacks of the rest, `deploy` [warns](./services/executor.md#record-triggers) instead, also about a global that `buildOptions.allowedRuntimeGlobals` allows.

An auth before-login hook runs together with your whole `tailor.config.ts`, so a top-level `process.env` read in the config fails the hook's build too, even if the hook itself never uses it. Read it behind a `typeof` check instead:

```typescript
const env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env;
```

You cannot change an installed package's code, and it may reference a global only on a code path your use never reaches. When you have confirmed that, allow the reference with `buildOptions.allowedRuntimeGlobals`, keyed by package name. List the globals to allow, or set `true` to allow all of them, including any the package only starts referencing in a later version. Code in that package that does reach the global throws a `ReferenceError` at runtime:

```typescript
export default defineConfig({
  name: "my-app",
  buildOptions: {
    allowedRuntimeGlobals: {
      "@ai-sdk/gateway": ["Buffer"],
    },
  },
});
```

`buildOptions.allowedRuntimeGlobals` has no effect on your own code. Packages from your own workspace (for example, a pnpm or npm workspace) are bundled from their source directory rather than from `node_modules`, so they count as your own code.

#### Removing unused code

Bundling leaves out code a function never reaches. By default, reading a property such as `shared.db.company` counts as something that may have an effect, so a call like `createService({ db: { company: shared.db.company } })` stays in the bundle even when nothing uses its result, together with every module it imports. When a bundle is larger than expected because of modules the function does not use, set `buildOptions.treeshake.propertyReadSideEffects` to `false`:

```typescript
export default defineConfig({
  name: "my-app",
  buildOptions: {
    treeshake: { propertyReadSideEffects: false },
  },
});
```

With `false`, a property read whose result is unused is removed, and so is a call that only exists to receive such a read. This also removes a read that exists only for its effect: a getter that initializes something when it is read, or a statement such as `settings.db.url;` that throws when `settings.db` is missing. Keep the default if your code or an installed package relies on a read like that.

Field and table definitions written with `db` and `t` count as having no effect, so they do not keep such a call in the bundle: with `propertyReadSideEffects: false`, `createService({ db: { company: shared.db.company }, fields: { note: db.string().index() } })` is removed when nothing uses its result. This applies to `db` and `t` that your own code imports by name from `@tailor-platform/sdk`, not to definitions in installed packages, and not when `treeshake.annotations` is `false`. A function called in a definition's arguments still runs, and keeps the whole definition in the bundle unless it is passed to the last method, as `label()` is in `db.string().description(label())` but not in `db.string().description(label()).index()`. A property read in a definition's arguments can be removed even with the default `propertyReadSideEffects`.

`treeshake` has four switches that control how unused code is removed from bundles. The values below are the SDK's defaults, which are tuned for the Tailor Platform runtime and rarely need changing. Most switches ask whether something has side effects, so `true` keeps it, while `annotations` asks whether to honor annotations, so `true` removes more:

```typescript
export default defineConfig({
  name: "my-app",
  buildOptions: {
    treeshake: {
      // true: keep an imported module even when none of its exports is used, so code
      // that runs on import (such as registering something on `globalThis`) stays.
      moduleSideEffects: false,
      // true: honor `@__PURE__` and `@__NO_SIDE_EFFECTS__` comment annotations.
      annotations: true,
      // true: keep a read of a global the bundle does not define even when its result is unused.
      unknownGlobalSideEffects: false,
      // true: keep a property read (`shared.db.company`) even when its result is unused.
      propertyReadSideEffects: true,
    },
  },
});
```

The settings apply to resolvers, the `body` of executors, workflow jobs, auth hooks, HTTP adapters, and `tailor function run`; other bundles, such as those of TailorDB hooks and of an executor's `condition`, are not affected. They are bundle-time settings, so already deployed functions must be redeployed to pick up a change.

### External Resources

You can reference resources managed by Terraform or other SDK projects to include them in your application's subgraph. External resources are not deployed by this project but can be used for shared access across multiple applications.

`external` and `asExternal()` are for `defineConfig()` only. A [workspace config](./workspace.md) declares every service it uses, and its applications share them by name.

```typescript
export default defineConfig({
  name: "my-app",
  db: {
    "shared-db": { external: true },
  },
  resolver: {
    "my-resolver": { external: true },
  },
  auth: { name: "shared-auth", external: true },
  idp: { name: "shared-idp", external: true },
});
```

**external**: Set to `true` to reference an external resource. The resource must already exist and be managed by another project (e.g., Terraform or another SDK application).

When using external resources:

- The resource itself is not deployed by this project
- The resource must be deployed and available before referencing it
- You can combine external resources with locally-defined resources
- TailorDB table names must remain unique across local and external TailorDB namespaces; `deploy` checks external TailorDB table names before applying changes
- A TailorDB namespace, resolver namespace, IdP, or Auth service that another application references as external cannot be deleted. `deploy` and `remove` both stop with `SERVICE_IN_USE` before changing anything and list every application that still uses it, including applications the `deploy` does not include. For `deploy`, keep the resource in the config that defines it, or deploy the referencing applications so that they stop using it, first or in the same `deploy`. For `remove`, first remove the referencing applications or deploy them so that they stop using it. The [`deploy` command reference](cli/application.md#deploy) lists the other uses that stop them
- Destructive operations like `tailordb truncate` (and `tailor seed apply --truncate`) automatically exclude external resources to prevent accidental data loss in shared resources
- Subscribing an executor to an external resource's events requires the config that owns the resource in the same `deploy`. Publishing is then enabled automatically, and `deploy` records the dependency so a later deploy without that config asks for confirmation instead of silently turning publishing off. An external Auth service is the exception: without the config that owns it, `deploy` leaves its `publishSessionEvents` as it is (see [Session Events](services/auth.md#session-events))
- An executor triggers on another config's TailorDB table or resolver only through a namespace its own config declares `external`. When the trigger names, or can only reach, a namespace that another config in the `deploy` defines and its own config does not declare, `deploy` stops with `DEPLOY_RESOURCE_NAMESPACE_UNDECLARED`. For a trigger that names no namespace while an external namespace the config declares has no owner in the `deploy`, it first asks to add that owner to `--config`

#### Types from another config

The types that describe a config, such as `Env` and the `getDB()` of `kyselyTypePlugin({ contentMapper: true })`, come from the `tailor.config.ts` of the project TypeScript is checking. A declaration that another project exports with them, such as `export type AppEnv = Env`, takes the importing project's types without an error: an `env` value that is a `string` in the exporting config reads as whatever type the importing config gives it. A `getDB()` imported from the file that `kyselyTypePlugin({ distPath })` writes keeps the tables of the config that generated it.

To share these types between applications, declare them in one [`defineWorkspace()` config](./workspace.md) (Beta). Its `Env` and `getDB()` cover every application, and `createScopedGetDB` narrows `getDB()` to the namespaces of one application, as a type check only: at runtime, every function can reach every namespace (see [Typed SQL Access](./workspace.md#typed-sql-access)). Before moving existing `defineConfig()` projects, read [Moving From Several `defineConfig()` Configs](./workspace.md#moving-from-several-defineconfig-configs): the first deploy takes over their resources and deletes the ones the workspace config does not declare.

#### Referencing another app's Auth with `asExternal()`

When the other app is in the same repository, import its `defineAuth` result and call `asExternal()` instead of writing the name by hand.

```typescript
// core/auth.ts
export const auth = defineAuth("core-auth", {
  machineUsers: { portal: { attributes: { role: "STAFF" } } },
  // ...
});
```

```typescript
// portal/tailor.config.ts
import { auth as coreAuth } from "../core/auth";

export default defineConfig({
  name: "portal",
  auth: coreAuth.asExternal(),
});
```

- The reference follows renames of the Auth service and of its machine users. It follows a renamed `idProvider` only in a `deploy` that includes both apps; otherwise `deploy` stops with `SERVICE_IN_USE` instead of deleting the provider the referencing app still uses.
- The machine user names reach the generated `tailor.d.ts`, so a misspelled `invoker` is a type error in the referencing app, including when it is written as an expression such as `flag ? "portal" : "other"`.
- Only the name and the machine users are taken over. Hooks, OAuth2 clients, and the rest of the definition stay with the app that owns the Auth service, so this project does not deploy them a second time.
- Put the `defineAuth` call in its own file, as above. Importing the other app's `tailor.config.ts` also runs the rest of that file.
- An Auth service defined in another repository cannot be imported. Reference it with `{ name: "...", external: true }`; `invoker` then accepts any string.

### Built-in IdP

Configure the Built-in IdP service using `defineIdp()`. See [IdP](./services/idp.md) for full documentation.

```typescript
import { defineIdp } from "@tailor-platform/sdk";

const idp = defineIdp("my-idp", {
  clients: ["my-client"],
  permission: {
    create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    read: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    update: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    sendPasswordResetEmail: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
  },
  userAuthPolicy: { allowedEmailDomains: ["*"] },
});

export default defineConfig({
  idp,
});
```

### Auth Service

Configure Auth service using `defineAuth()`. See [Auth](./services/auth.md) for full documentation.

```typescript
import { defineAuth } from "@tailor-platform/sdk";
import { user } from "./tailordb/user";

const auth = defineAuth("my-auth", {
  userProfile: {
    type: user,
    usernameField: "email",
    attributes: { role: true },
  },
  idProvider: idp.provider("my-provider", "my-client"),
});

export default defineConfig({
  auth,
});
```

### Static Websites

Configure static website hosting using `defineStaticWebSite()`. See [Static Website](./services/staticwebsite.md) for full documentation.

```typescript
import { defineStaticWebSite } from "@tailor-platform/sdk";

const website = defineStaticWebSite("my-website", {
  description: "My Static Website",
});

export default defineConfig({
  staticWebsites: [website],
});
```

### Secret Manager

Configure secrets using `defineSecretManager()`. See [Secret Manager](./services/secret.md) for full documentation.

```typescript
import { defineSecretManager } from "@tailor-platform/sdk";

export const secrets = defineSecretManager({
  "api-keys": {
    "stripe-secret-key": process.env.STRIPE_SECRET_KEY!,
    "sendgrid-api-key": process.env.SENDGRID_API_KEY!,
  },
});

export default defineConfig({
  secrets,
});
```

### Environment Variables

Use `env` in `defineConfig()` for non-secret values that application code needs at runtime, such as environment names, feature flags, and public service URLs. Values must be strings, numbers, or booleans.

```typescript
export default defineConfig({
  name: "my-app",
  env: {
    foo: 1,
    bar: "hello",
    baz: true,
  },
});
```

A value can reference a [static website](./services/staticwebsite.md#type-safe-url-references) through its `url` property, the same reference `cors` and OAuth2 redirect URIs accept. Resolver, executor, workflow job, and auth before-login hook code, and TailorDB migration scripts, then read the deployed website URL:

```typescript
const website = defineStaticWebSite("my-frontend", { description: "Frontend" });

export default defineConfig({
  name: "my-app",
  env: {
    siteUrl: website.url, // https://my-frontend.example.com
    callbackUrl: `${website.url}/callback`, // https://my-frontend.example.com/callback
  },
  staticWebsites: [website],
});
```

This resolves even when the same deploy both creates the website and reads its URL — one `deploy` call is enough, with no second, manually-triggered `deploy` needed. If the referenced website does not exist at all, the CLI warns and leaves the unresolved reference in place. If the reference still can't be resolved after this deploy's rebuild, the deploy fails instead of shipping the unresolved reference. This platform lookup only happens during `deploy`; `function run` passes the literal `<name>:url` string unchanged, since it never talks to the platform to resolve it.

`tailor.config.ts` runs locally when an SDK command loads the config. If values come from your shell or an env file, SDK commands can load them before config evaluation with the global [`--env-file`](./cli-reference.md#environment-file-loading) and `--env-file-if-exists` options:

```typescript
export default defineConfig({
  name: "my-app",
  env: {
    foo: Number(process.env.FOO ?? "1"),
    bar: process.env.BAR ?? "hello",
    baz: (process.env.BAZ ?? "true") === "true",
  },
});
```

If the same config defines an auth before-login hook, `tailor deploy` fails with `FORBIDDEN_RUNTIME_GLOBAL` when the config reads `process.env` outside a `typeof process` check (see [Node-only globals](#node-only-globals)). Read it behind that check, or pass literal values, or values generated into a config module before deployment, and read them from the hook's `env` argument.

When the SDK deploys application code or runs detected service code with `function run`, it passes the values `tailor.config.ts` evaluated to as the `env` argument -- except a static website `<name>:url` reference, which only `deploy` resolves (see above). Do not read `process.env` from deployed resolvers, executors, workflow jobs, auth hooks, or migration scripts; Node-side environment variables are not available there. Put sensitive values in [Secret Manager](./services/secret.md) instead of `env`.

Deployed resolver and executor bodies, workflow jobs, and auth hooks always run with the `env` deployed with their code, even when a failed migration brings the earlier code back. With pending TailorDB migrations, the new code and `env` apply before the migrations run, so change a value that turns on code for the migrated tables in a later deploy. Executor callbacks outside `body`, such as `condition` and `url`, get their new code and the new `env` together, when the deploy updates the executor after pending TailorDB migrations.

| Code location             | Runtime access                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Resolver body             | `body: ({ env }) => ...`                                                                                                                  |
| Executor callbacks        | `body: ({ env }) => ...`, `url: ({ env }) => String(env.bar)`, `variables: ({ env }) => ({ enabled: env.baz })`, or similar callback args |
| Workflow job body         | `body: (input, { env }) => ...`                                                                                                           |
| Auth before-login hook    | `handler: async ({ env }) => ...`                                                                                                         |
| TailorDB migration script | `main(trx, { env }: MigrationContext)`, or each step's `run(trx, { env })`                                                                |
| `function run`            | Same `env` argument shape as the detected resolver, executor, or workflow job                                                             |

```typescript
// In resolvers
body: ({ input, env }) => {
  return {
    result: input.multiplier * env.foo,
    message: env.bar,
    enabled: env.baz,
  };
};

// In executors
body: ({ newRecord, env }) => {
  console.log(`Environment: ${env.bar}, User: ${newRecord.name}`);
};

// In workflow jobs
body: (input, { env }) => {
  console.log(`Environment: ${env.bar}`);
  return { value: env.foo };
};

// In auth before-login hooks
hooks: {
  beforeLogin: {
    handler: async ({ claims, idpConfigName, env }) => {
      console.log(`Environment: ${env.bar}`);
    },
    invoker: "hook-invoker",
  },
};

// In TailorDB migration scripts
export async function main(trx: Transaction, { env }: MigrationContext): Promise<void> {
  if (!env.baz) return;
  await trx.updateTable("User").set({ stage: env.bar }).execute();
}
```

#### Secret Detection

`env` values are deployed as plaintext, so loading a config fails when one of them looks like a credential:

```
Error [CONFIG_INVALID]: tailor.config.ts: Invalid Tailor config:
  - env.SLACK_BOT_TOKEN: Secret detected (matched slack: SLACK_TOKEN). See https://github.com/secretlint/secretlint/blob/HEAD/docs/rules/slack.md#SLACK_TOKEN
  Details: 'env' values are deployed as plaintext and are readable by anyone who can read the application's configuration.
  Suggestion: Define these with defineSecretManager() instead, and read them through Secret Manager at runtime.
  If a value is genuinely safe to keep in 'env', allow it where it is defined: SLACK_BOT_TOKEN: { value: ..., allowSecretReason: "<why this is safe>" }
```

Each finding names the pattern that matched and links to its description, so a value flagged as an AWS account id is distinguishable from one flagged as an AWS secret access key.

Move the value to [Secret Manager](./services/secret.md) to fix this. Detection recognizes the credential formats published by common providers, such as Slack, GitHub and AWS.

A value that is merely long and random-looking, with no recognizable provider format, is reported as a warning instead and does not fail the command.

When detection is wrong about a value, allow it in place with `allowSecretReason`, stating why the value is safe to deploy as plaintext:

```typescript
export default defineConfig({
  name: "my-app",
  env: {
    slackRelayUrl: {
      value: process.env.SLACK_RELAY_URL ?? "",
      allowSecretReason: "Public relay endpoint; the token it proxies stays in Secret Manager.",
    },
  },
});
```

This silences both the failure and the warning, so it also covers a value that is random-looking without being a credential — say so in the reason. Only string and number values accept an allowance: a boolean is never flagged, so it never needs one.

Application code still reads `env.slackRelayUrl` as the value itself: the wrapper only carries the reason and does not reach the deployed application.

### Workflow Service

Configure Workflow service by specifying glob patterns for workflow files:

```typescript
export default defineConfig({
  workflow: {
    files: ["workflows/**/*.ts", "!workflows/**/*.draft.ts"],
  },
});
```

**files**: Glob patterns to match workflow files. Required. A pattern starting with `!` excludes files, and test files are excluded by default; see [Service Configuration](#service-configuration).

**ignores** (deprecated): Glob patterns to exclude files. Optional. Write `!` patterns in `files` instead. Specifying `ignores` replaces the default test-file exclusion; see [Service Configuration](#service-configuration).

### Workflow Execution Policies

Register workspace-scoped execution policies that workflow job functions reference at runtime for per-key concurrency control. See [Execution Policies](./services/workflow.md#execution-policies) in the Workflow guide for the declaration API.

```typescript
import { defineWorkflowExecutionPolicies } from "@tailor-platform/sdk";

const executionPolicies = defineWorkflowExecutionPolicies((define) => ({
  premium: define({ concurrencyPolicy: { maxConcurrentExecutions: 5 } }),
  tenantApi: define({
    name: "tenant-api",
    matchType: "prefix",
    concurrencyPolicy: { maxConcurrentExecutions: 3 },
  }),
}));

export default defineConfig({
  workflow: {
    files: ["workflows/**/*.ts"],
    executionPolicies,
  },
});
```

### Plugins (Beta)

Configure plugins using `definePlugins()`, exported as `export const plugins`.

`kyselyTypePlugin` is required to use `getDB()` in resolvers, executors, and workflows.

```typescript
import { definePlugins } from "@tailor-platform/sdk";
import { enumConstantsPlugin } from "@tailor-platform/sdk/plugin/enum-constants";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

export const plugins = definePlugins(
  kyselyTypePlugin({ distPath: "./generated/tailordb.ts" }),
  enumConstantsPlugin({ distPath: "./generated/enums.ts" }),
);
```

Relative output paths in the options of the built-in plugins, such as `distPath`, are resolved against the directory of `tailor.config.ts`, so `tailor generate` writes to the same place from any directory.

When several TailorDB namespaces define a table with the same name, which namespaces of different applications in a [`defineWorkspace()` config](./workspace.md#services-and-applications) (Beta) can, `fileUtilsPlugin`, `enumConstantsPlugin`, and seedPlugin name that table after its namespace: `fileUtilsPlugin` keys it `"crm-db.Customer"`, `enumConstantsPlugin` starts its constants with the namespace (`CrmDbCustomerTier`), and seedPlugin names its files `crm-db.Customer.jsonl` and `crm-db.Customer.schema.ts`. A table whose name only one namespace defines keeps its own name. The `Table`, `Insertable`, `Selectable`, and `Updateable` types that `kyselyTypePlugin` generates take a table name alone, so for such a name they describe the tables of every namespace that defines it at once. Queries through `getDB("crm-db")` are typed by that namespace's tables, and `Namespace["crm-db"]["Customer"]` from the same module is that namespace's table type.

Set `temporal: true` to read date, datetime, and time fields as `Temporal.PlainDate`, `Temporal.Instant`, and `Temporal.PlainTime` values instead of `Date` values and strings; a time field inside an object stays a string. v3 changes the default to `true`. Set `temporal: false` to keep the current types there; when you upgrade to v3, `tailor upgrade` adds it to calls that leave the option out, and reports the calls whose options it cannot read or change, or where the same file shows that `temporal` may be `undefined`.

Set `decimal: true` to read TailorDB decimal fields as [`Decimal`](https://mikemcl.github.io/decimal.js/) values from decimal.js instead of strings:

```typescript
kyselyTypePlugin({ distPath: "./generated/tailordb.ts", decimal: true });
```

The generated table types then give each decimal column the type `Decimal` when you read it, and accept `Decimal` or a string when you write it. The columns come back as `Decimal` whatever name the query gives them, so `select price as p` and `sum(price)` are covered; a decimal field inside an object stays a string. Every result column the Platform reports as `numeric` becomes a `Decimal`: decimal columns, and aggregates and arithmetic over them (`sum(price)`, `avg(price)`, `price * 2`). Aggregates over integer or float columns come back as numbers, and so can an expression with a decimal literal in the select list, such as `price * 1.1 as v`, because the Platform can compute it in floating point. Kysely types an aggregate such as `sum()` as `string | number | bigint`, so read a decimal aggregate with `new Decimal(String(row.total))`. A number has no `Decimal` methods, so read such an expression the same way, with `new Decimal(String(row.v))`; the value keeps its floating-point error, so for an exact result, select the column and compute in your function, such as `row.price.times("1.1")`. `Decimal` parameters are sent without an exponent (`new Decimal("1e-7")` is sent as `"0.0000001"`). The generated `getDB()` imports `Decimal` from `@tailor-platform/sdk/runtime`, which also exports the class for your own code. A function that uses this `getDB()` bundles decimal.js; a function that does not use the option does not.

With `contentMapper: true`, set `decimal: true` the same way; the `getDB` you import from `@tailor-platform/sdk/plugin/kysely-type/db` then returns `Decimal` values, and TypeScript derives the `Decimal` column types through the content mapper.

`kyselyTypePlugin` requires either `distPath` or `contentMapper: true`, and accepts only one of them. With `contentMapper: true`, `tailor generate` writes no types file, and you import `getDB()` from the SDK instead:

```typescript
kyselyTypePlugin({ contentMapper: true });
```

```typescript
import { getDB } from "@tailor-platform/sdk/plugin/kysely-type/db";
```

TypeScript 7.1 or later derives the types of that `getDB()` from your TailorDB definitions and the plugin options, `temporal` included, when the SDK is enabled as a content mapper for `.tailor` files as described in [Type Definitions Without `tailor generate`](#type-definitions-without-tailor-generate-beta). Without the mapper, `getDB()` accepts no namespace name, so every call fails to type-check; use `distPath` instead of `contentMapper: true` so `tailor generate` writes the types file, and import `getDB()` from that file.

To let some of your code reach only some namespaces, create a `getDB` narrowed to them with `createScopedGetDB` from the same module, and import that one in place of the SDK's:

```typescript
import { createScopedGetDB } from "@tailor-platform/sdk/plugin/kysely-type/db";

export const getDB = createScopedGetDB<"customer-db" | "order-db">();
```

Passing this `getDB` another namespace, or a table of another namespace, fails to type-check. It is the same `getDB` when your code runs, so it restricts nothing at runtime. To keep code from importing the unrestricted `getDB`, forbid `@tailor-platform/sdk/plugin/kysely-type/db` with your linter's `no-restricted-imports` outside the file that calls `createScopedGetDB`.

With `distPath`, create the narrowed `getDB` from the `Namespace` type of the generated file with `createGetDB` from `@tailor-platform/sdk/kysely`. When the plugin sets `temporal: true`, pass `{ temporal: true }` as well, so the values match the generated types:

```typescript
import { createGetDB } from "@tailor-platform/sdk/kysely";
import type { Namespace } from "../../generated/tailordb";

export const getDB = createGetDB<Pick<Namespace, "customer-db" | "order-db">>();
```

Then forbid importing `getDB` from the generated file. For example, an `.oxlintrc.json` where `src/shop/db.ts` creates the narrowed `getDB` reports any other file that imports the unrestricted one, from either module:

```json
{
  "rules": {
    "no-restricted-imports": [
      "error",
      {
        "paths": [
          {
            "name": "@tailor-platform/sdk/plugin/kysely-type/db",
            "message": "Import getDB from src/shop/db.ts."
          }
        ],
        "patterns": [
          {
            "group": ["**/generated/tailordb"],
            "importNames": ["getDB"],
            "message": "Import getDB from src/shop/db.ts."
          }
        ]
      }
    ]
  },
  "overrides": [{ "files": ["src/shop/db.ts"], "rules": { "no-restricted-imports": "off" } }]
}
```

The types follow edits to your TailorDB definition files and to the plugin options. A definition file added while TypeScript is running is not picked up, whether you only create it or also open it in the editor: restart the TypeScript server in your editor, or the `tsc --watch` process. A single `tsc` run always reads the current files.

#### Aggregate results

A query through `getDB()` reads `eb.fn.countAll()` and `eb.fn.count("id")` as `number`, without a type argument, because the platform always returns a count as a number. `eb.fn.countAll("Order")` is read as `number` as well. `min` and `max` are typed as the column they read. `sum` and `avg` keep Kysely's default types (`string | number | bigint` and `string | number`), because the value depends on the field: aggregates over `db.int()` and `db.float()` fields return numbers, and over a `db.decimal()` field they return a string such as `"15.750000"`. Over an empty table, `sum`, `avg`, `min`, and `max` return `null`, so give `sum` and `avg` a type argument that matches the field and includes `null`:

```typescript
const row = await getDB("tailordb")
  .selectFrom("Order")
  .select((eb) => [
    eb.fn.countAll().as("orders"), // number
    eb.fn.sum<number | null>("qty").as("totalQty"), // db.int() field
    eb.fn.sum<string | null>("amount").as("totalAmount"), // db.decimal() field
  ])
  .executeTakeFirstOrThrow();
```

This typing applies to every `Kysely` in the TypeScript program that resolves the same `kysely` package as the SDK, including one you import from `kysely` yourself for another database. If that database returns counts as strings, as the `pg` driver does, pass the type argument explicitly: `eb.fn.countAll<string>()`.
