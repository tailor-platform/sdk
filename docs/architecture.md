# Architecture

## Overview

The SDK is a monorepo with these packages:

```
packages/
├── sdk/                      # Main SDK: configuration APIs + CLI
├── create-sdk/               # Project scaffolding (npm create @tailor-platform/sdk)
├── eslint-plugin-sdk/        # Lint rules for SDK applications
├── sdk-codemod/              # Codemod runner for SDK upgrades
├── sdk-plugin-architecture/  # CLI plugin: tailor architecture
├── sdk-plugin-frontend/      # SDK plugin: builds and uploads frontend assets on deploy
├── sdk-plugin-seed/          # CLI plugin: tailor seed
├── sdk-plugin-setup/         # CLI plugin: tailor setup
├── sdk-plugin-tailordb-erd/  # CLI plugin: tailor tailordb erd
├── sdk-plugin-function-ui/   # CLI plugin: tailor function ui
├── sdk-plugin-workflow-ui/   # The Workflow tab of tailor studio
├── sdk-plugin-studio/         # CLI plugin: tailor studio
├── shared/                   # Internal utilities (private; bundled into each package that imports it)
└── tailor-proto/             # Protocol buffer definitions (private; bundled into sdk)
example/                      # Development/testing example app
```

The main `packages/sdk` has four core modules:

```
src/
├── configure/   User-facing API (defineConfig, db.table, createResolver, ...)
├── parser/      Validation & transformation layer (Zod schemas → internal types)
├── cli/         CLI commands, bundling, deployment
└── plugin/      Plugin system (manager + built-in plugins)
```

These modules have strict import boundaries, declared in [`packages/sdk/.oxlintrc.json`](../packages/sdk/.oxlintrc.json) and enforced by oxlint (see [Import Boundaries](#import-boundaries)).

Besides these, `src/runtime/` holds SDK code that executes inside deployed functions on the platform — typed `tailor.*` API wrappers and field value validation (`runtime/field-parse.ts`). It is importable at runtime from every layer, so it is where configure and cli share runtime behavior without crossing their closed boundaries.

The essential constraint: **configure cannot depend on parser/cli at runtime**, because configure code is bundled into user output (resolvers, executors, workflows). Any runtime dependency pulled into configure inflates user bundle sizes.

The configure module's import boundaries enforced by oxlint:

1. **Cannot import from `cli/`** — CLI is deployment tooling, not user runtime
2. **Cannot import from `parser/`** (except `parser/**/types.ts`, type-only) — prevents Zod from leaking into user bundles
3. **Cannot import from `plugin/`** (except `plugin/types.ts`, type-only) — prevents plugin system code from bundling into user output
4. **Can only import allowlisted `utils/` modules** — pure helpers such as `brand` and `plugin-validation-error` are explicitly allowed by oxlint; other utils helpers may have dependencies that would inflate user bundle sizes
5. **Can import only types from `zod`** — a runtime `zod` import would bundle Zod into user output

Parser, plugin, and `src/vitest/` modules cannot import `cli/` either, and `src/types/` imports none of `configure/`, `parser/`, `plugin/`, and `cli/`.

## Design Decisions

### Import Boundaries

Every import boundary in `packages/sdk/src` is declared in the options of the local oxlint rule `local/import-boundaries`, set once in the top-level `rules` of `packages/sdk/.oxlintrc.json`:

- `zones`: what the files a zone's globs match may import. The first entry whose `to` (module paths) or `packages` (package names) matches an import decides `none`, `type` (type-only imports), or `all`. Every zone that matches a file applies and the strictest verdict wins, so a file in several zones, such as a configure pure type module, keeps the restrictions of all of them.
- `layers`: the order of the [CLI Layers](#cli-layers).
- `private`: folders that only their own modules may import, such as each command's ([CLI Command Boundaries](#cli-command-boundaries)).

The rule resolves `#/`, relative specifiers, and the package's own name to module paths, so `#/cli/x`, `../cli/x`, and `../cli/x.js` get one verdict, and so do `#/configure` and `@tailor-platform/sdk`: `aliases` maps `@tailor-platform/sdk` and `@tailor-platform/sdk/plugin` to `configure/index` and `plugin/index`, as the `paths` of `packages/sdk/tsconfig.json` do. Other subpaths, such as `@tailor-platform/sdk/cli`, resolve to `dist` through `exports`, so the rule treats them as packages and leaves them to review. It skips `*.test.ts` files and test fixtures (`__test_fixtures__/`). It checks imports, re-exports, side-effect imports, string-literal `import()`, and `import("…")` type references; an `import()` of a computed specifier is left to review. An import is type-only when it is `import type`, `export type`, a list of only inline `type` specifiers, or an `import("…")` type reference.

A one-off exception is a line-scoped `eslint-disable-next-line local/import-boundaries` with its reason, such as the one in `plugin/manager.ts`. Restrictions that point an import of a package or a named export to the SDK's wrapper (`node:path` to `pathe`, `styleText` to the CLI logger) are not boundaries and stay in `no-restricted-imports` overrides.

The boundaries live in one rule's options rather than in `no-restricted-imports` overrides because an override's settings for a rule replace those of every earlier override matching the same file, so each override had to repeat the restrictions of the ones it shadowed. For the same reason, no override sets `local/import-boundaries`; `packages/sdk/scripts/oxlintrc-imports.test.ts` fails when one does.

### Schema/Types Separation (Zod Bundling Prevention)

**Problem:** `export type * from "./module"` looks like a type-only re-export, but bundlers still resolve the entire module graph including runtime dependencies. If a configure module re-exports types from a parser module that imports Zod, Zod gets bundled into user output.

**Example of the problem chain:**

```
configure/auth/index.ts
  → export type * from "../../parser/auth"
    → parser/auth/index.ts
      → import { schema } from "./schema"
        → import { z } from "zod"  ← bundled into user output!
```

**Solution:** Three kinds of type homes, none of which can reach Zod:

1. **Generated types** — Zod schemas live in `parser/**/schema.ts`, which exports schemas, never types; their types are generated into `src/types/*.generated.ts` by zinfer (`pnpm generate`). `src/types/` contains only these and `helpers.ts` (generic utilities).
2. **Pure type modules** — hand-written shared types live next to the code that owns them, in `parser/**/types.ts`, `configure/**/types.ts`, `configure/**/*.types.ts`, `plugin/types.ts`, and `runtime/types.ts`: e.g. `parser/service/tailordb/types.ts` (parsed structures), `configure/services/auth/types.ts` (config input types), `plugin/types.ts` (plugin authoring types), `runtime/types.ts` (runtime principal types). oxlint enforces that these files contain type-only imports, keep their layer's import boundaries, and reference neither `cli`, `zod`, nor `**/schema` — even type-only, so the user's tsc never loads Zod's type machinery either.
3. **Cross-layer access** — otherwise-closed boundaries (configure → parser and plugin, parser → configure, cli → configure, plugin → configure) are open _only_ for pure type modules, _only_ type-only. Exceptions: built-in plugins (`plugin/builtin/**`) may import configure; `plugin/manager.ts` may import `configure/services/tailordb/index` (`db`, to build plugin-generated tables); and `cli/lib.ts` and `cli/workflow/start.ts` import types from the public entry `@tailor-platform/sdk`, so the `./cli` d.ts references them there instead of inlining them, and the generated `declare module "@tailor-platform/sdk"` narrows them.

Because a pure type module's import closure contains no runtime modules at all, even a bundler that resolves the full module graph finds nothing to include.

**Verification:** `check:zod-isolation` (part of `pnpm check`) walks the import closure of every `package.json#exports` entry in `dist/` and fails if any entry other than `./cli` can reach a zod import — in its rolled-up `.d.mts` graph (type level) or its `.mjs` graph (runtime level).

### Plugin Entry Point Separation

Built-in plugins are exported as separate entry points (`@tailor-platform/sdk/plugin/kysely-type`, etc.) rather than from the main `@tailor-platform/sdk` entry point. This prevents the CLI layer from being pulled into `tailor.config.ts` when users import a plugin.

### Parser as Intermediary

The CLI module cannot import from configure directly (except configure pure type modules, type-only, and the public-entry type imports above). Instead, it uses parser as an intermediary. This ensures:

1. Configure stays minimal (user-facing API only)
2. Validation logic lives in one place (parser)
3. CLI depends on validated/transformed types, not raw user input

For TailorDB, `TailorDBService.loadTypes()` (`src/cli/services/tailordb/service.ts`) runs the parser's `parseTypes` (inflection, relationship building) on the tables it loads, and `processNamespacePlugins()` runs it again after namespace plugins add tables; read the parsed types from `types`.

### CLI Plugin Dispatch

`main.ts` wires politty's `onUnknownSubcommand` to `dispatchPluginWithInstallHint` (`packages/sdk/src/cli/plugin/plugin.ts`); [CLI Plugins](../packages/sdk/docs/cli-reference.md#cli-plugins-beta) describes what users see.

- politty calls `onUnknownSubcommand` for a top-level name (`tailor seed`) before `runMain`'s `setup` and for a nested one (`tailor tailordb erd`) after it, and in neither case runs the effects of `globalArgs` (such as `--verbose`) first, so host-side preparation for a plugin belongs in the dispatcher.
- The dispatcher reads `--env-file` and `--profile` from the forwarded args itself, before the plugin parses them. A first-party plugin that passes options to `createCommonArgs()` needs the same options in `KNOWN_PLUGIN_COMMON_ARGS_OPTIONS`, and one that changes how it parses `--profile` needs the same change in `explicitProfileFromArgs`.

### CLI Command Boundaries

A top-level command's directory, `cli/commands/<name>/` (or its file, `cli/commands/<name>.ts`), holds the command's definition and the code only that command uses. Code that another command or a module outside `cli/commands/` uses lives in a feature directory, `cli/<name>/`, instead (or in a lower layer when a project or foundation module uses it; see [CLI Layers](#cli-layers)): `tailor remove` uses the deploy planners in `cli/deploy/`, not `cli/commands/deploy/`. The `private` entry of [`local/import-boundaries`](#import-boundaries) rejects an import of a command's module from outside that command. Two entry points are exempt: `cli/main.ts`, which builds the command tree, and `cli/lib.ts`, which re-exports command functions as the [programmatic API](programmatic-api.md) (`@tailor-platform/sdk/cli`). So are tests (`*.test.ts`, `*.test-d.ts`), test helpers, and test fixtures.

Keeping the code other modules use out of `cli/commands/` lets a command change its options, output, and internal helpers without touching another command.

### CLI Layers

The directories under `src/cli/` form layers. A module may import its own layer and the layers below it. The `layers` entry of [`local/import-boundaries`](#import-boundaries) rejects an import of a module in a higher layer. Tests, test helpers, and test fixtures are exempt.

| Layer        | Under `src/cli/`                                                                                | Holds                                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry points | `main.ts`, `lib.ts`                                                                             | The command tree, and `@tailor-platform/sdk/cli`: the programmatic API and the CLI plugin toolkit                                                 |
| Commands     | `commands/`                                                                                     | Command definitions and the code only one command uses ([CLI Command Boundaries](#cli-command-boundaries))                                        |
| Features     | every directory no other layer lists (`deploy/`, `tailordb/`, `workflow/`, ...)                 | A feature's code that commands and other features use                                                                                             |
| Project      | `bundler/`, `cache/`, `config/`, `services/`                                                    | Loading the user's project: `tailor.config.ts`, the services it defines, bundling, and the bundle cache                                           |
| Foundation   | `args/`, `crashreport/`, `errors/`, `platform/`, `process/`, `telemetry/`, `ui/`, `ts-hook.mjs` | Command and option parsing, `CLIError`, the Platform client and credentials, the CLI process, terminal output and prompts, crash reports, tracing |

A new directory is a feature until the `layers` entry in `packages/sdk/.oxlintrc.json` lists it in a lower layer. Features import each other; `import/no-cycle` keeps that acyclic. When a lower module needs code from a higher one, move that code down to a layer both may import.

### CLI Command Design: Flags Over Positionals

politty's plugin dispatch ([CLI Plugin Dispatch](#cli-plugin-dispatch)) skips any command that defines `run`, regardless of whether that `run` parses a positional — so a command that both parses one and has `subCommands` (a "hybrid") leaves no way to tell an unrecognized first argument apart from a subcommand name.

- Prefer flags and subcommands over positional arguments. They're order-independent, unambiguous, and subcommand groups remain a plugin extension point.
- If a leaf command needs a positional, limit it to a single natural subject (e.g. `api inspect <endpoint>`) and give that command **no** `subCommands` of its own.
- Don't add a new hybrid command. `api` (`packages/sdk/src/cli/commands/api/index.ts`) is the one existing exception; this doesn't apply retroactively to commands whose `run` just forwards to a default subcommand with no arguments.

## Package Exports

| Entry point                     | Source module       | Used by                                                            |
| ------------------------------- | ------------------- | ------------------------------------------------------------------ |
| `@tailor-platform/sdk`          | `configure/`        | SDK users in `tailor.config.ts`, resolvers, executors, workflows   |
| `@tailor-platform/sdk/cli`      | `cli/lib.ts`        | [Programmatic API](programmatic-api.md) and the CLI plugin toolkit |
| `@tailor-platform/sdk/test`     | `utils/test/`       | Test utilities (`createTailorDBHook`, etc.)                        |
| `@tailor-platform/sdk/kysely`   | `kysely/`           | Kysely type re-exports                                             |
| `@tailor-platform/sdk/plugin`   | `plugin/`           | Custom plugin development                                          |
| `@tailor-platform/sdk/plugin/*` | `plugin/builtin/*/` | Built-in plugins (kysely-type, enum-constants, file-utils, seed)   |
