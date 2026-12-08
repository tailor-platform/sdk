---
paths:
  - "packages/sdk/src/configure/**/*.ts"
  - "packages/sdk/src/parser/**/*.ts"
  - "packages/sdk/src/cli/**/*.ts"
  - "packages/sdk/src/plugin/**/*.ts"
  - "packages/sdk/src/types/**/*.ts"
---

# SDK Internals

## API Naming: `define*` vs `create*`

Public functions in `src/configure/` follow a strict naming convention.

| Prefix    | Meaning                                 | Output                                                                                           | Where used                                                               |
| --------- | --------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `define*` | Declarative resource specification      | Pure data/config struct (no SDK-managed runtime methods)                                         | `tailor.config.ts` as resource entries                                   |
| `create*` | Instantiation of a runtime-capable unit | Object with runtime-capable methods (`start`, `wait`, `resolve`) or user-written `body` function | Standalone files as default/named exports, or inside workflow job bodies |

**`define*` examples:** `defineConfig`, `defineAuth`, `defineIdp`, `defineStaticWebSite`, `defineAIGateway`, `defineSecretManager`, `definePlugins`

**`create*` examples:** `createResolver`, `createExecutor`, `createWorkflow`, `createWorkflowJob`, `createWaitPoint`, `createWaitPoints`, `createHttpAdapter`

Decision rule: if the result has a method that calls the platform at runtime (`.start()`, `.wait()`, `.resolve()`, etc.) or carries a user-written `body` function, use `create*`. If the result is purely a typed config object that tooling/deployer reads, use `define*`.

## Module Architecture and Import Rules

The SDK enforces strict module boundaries to maintain a clean architecture:

**Module Responsibilities:**

1. **Configure Module** (`src/configure/**/*.ts`):
   - Library interface directly used by SDK users
   - Must be kept minimal in implementation size
   - Provides type-safe configuration APIs

2. **Parser Module** (`src/parser/**/*.ts`):
   - Validates and parses definitions created in configure module
   - Acts as intermediary between configure and cli modules
   - **Note**: Parse operations for TailorDB (inflection, relationship building) are performed automatically in `TailorDBService.loadTypes()` (located in `src/cli/services/tailordb/service.ts`)

3. **CLI Module** (`src/cli/**/*.ts`):
   - Implements CLI commands
   - Performs transform, bundle, apply operations
   - Uses parser module to process user configurations

**Import Restrictions (declared in the options of the oxlint rule `local/import-boundaries` in `packages/sdk/.oxlintrc.json`; see [Import Boundaries](../../docs/architecture.md#import-boundaries)):**

An import of `@tailor-platform/sdk` counts as an import of `configure/index`, and one of `@tailor-platform/sdk/plugin` as an import of `plugin/index`. `*.test.ts` files and test fixtures are not checked.

Change a boundary in that declaration, never in an `overrides` entry: an override's options replace the whole declaration for the files it matches. Restrictions that point an import to the SDK's wrapper (`node:path` to `pathe`, `styleText` to the CLI logger) stay in `no-restricted-imports`.

1. **Configure Module** (`src/configure/**/*.ts`):
   - ❌ Cannot import from `cli` module
   - ❌ Cannot import from `parser` / `plugin` modules — **except their pure type modules, type-only**
   - ⚠️ Can only import types from `zod` (runtime imports are forbidden)

2. **Parser Module** (`src/parser/**/*.ts`):
   - ❌ Cannot import from `cli` module
   - ❌ Cannot import from `configure` module — **except configure pure type modules, type-only**

3. **CLI Module** (`src/cli/**/*.ts`):
   - ❌ Cannot import from `configure` module — **except configure pure type modules, type-only**. `cli/lib.ts` and `cli/workflow/start.ts` import types from the public entry `@tailor-platform/sdk`, which keeps them external in the `./cli` d.ts
   - Uses parser module to process user configurations
   - ❌ Cannot import a command's module (`cli/commands/<name>/**`, `cli/commands/<name>.ts`) from outside that command (`private` in `local/import-boundaries`; `cli/main.ts`, `cli/lib.ts`, tests, test helpers, and test fixtures are exempt). Put code another module uses in `cli/<name>/`, or in a lower layer when a project or foundation module uses it — see [CLI Command Boundaries](../../docs/architecture.md#cli-command-boundaries)
   - ❌ Cannot import a module of a higher CLI layer (`layers` in `local/import-boundaries`; tests, test helpers, and test fixtures are exempt) — see [CLI Layers](../../docs/architecture.md#cli-layers) for the layers and the directories in each

4. **Plugin Module** (`src/plugin/**/*.ts`):
   - ❌ Cannot import from `cli` module
   - ❌ Cannot import from `configure` module — **except configure pure type modules, type-only**. Built-in plugins (`plugin/builtin/**`) may import `configure`, and `plugin/manager.ts` may import `configure/services/tailordb/index` (`db`, at runtime, to build plugin-generated tables) and `configure/services/tailordb/permission` (its permission types)

5. **Types Module** (`src/types/**/*.ts`):
   - Contains only zinfer-generated types and `helpers.ts` (generic utilities)
   - ❌ Cannot import from `configure`, `cli`, `parser`, `plugin` modules

## Pure Type Modules

Shared hand-written types live in **pure type modules** owned by each layer:
`parser/**/types.ts`, `configure/**/types.ts`, `configure/**/*.types.ts`,
`plugin/types.ts`, `runtime/types.ts`. These files define types (they are not
re-export shims) and are the only files other layers may reach across closed
boundaries — always type-only.

Pure type module rules (enforced by oxlint):

- All imports must be type-only (`import type`)
- ❌ No `cli` imports, even type-only
- ❌ No `zod` imports, even type-only
- ❌ No `**/schema` imports, even type-only — schema-derived types must come
  from zinfer output (`src/types/*.generated.ts`)

This guarantees, by construction, that importing the SDK's user-facing entry
points never loads zod — neither its runtime code nor its type machinery. The
`check:zod-isolation` script (part of `pnpm check`) verifies this on the built
artifacts: every `package.json#exports` entry except `./cli` must be zod-free
in both its `.d.mts` and `.mjs` import closures.

## No Import Cycles (Type-Level Included)

The `src/` module graph must stay acyclic, counting type-only imports as
edges. Two complementary checks enforce this:

- oxlint `import/no-cycle` with `ignoreTypes: false` rejects cycles formed by
  import declarations in linted files.
- `check:import-cycles` (part of `pnpm check`) builds the full graph —
  including lint-ignored generated files and inline `import("...")` type
  references emitted by zinfer — and fails on any strongly connected
  component.

When two pure type modules would need each other, move the shared type into
the module that semantically owns it and re-export from the other (see
`PluginAttachment`, defined in `configure/services/tailordb/types.ts` and
re-exported by `plugin/types.ts`).

**Type Import Rules:**

- Always use type-only imports for consistency: `import type { Foo } from "..."` or `import { type Foo } from "..."`
- Prefer inline type imports: `import { type Foo } from "..."`

## Preventing Bundling Issues with Zod and Type-Only Dependencies

**Problem:** Even with `export type *` syntax, bundlers resolve the entire module graph including runtime dependencies. This can cause unnecessary libraries like zod to be bundled into output files.

**Root Cause:**

- `export type * from "./module"` is TypeScript syntax for the type system, not a bundler instruction
- Bundlers follow the module chain and include all runtime imports, even when only types are needed
- Example: `configure/auth` → `parser/auth` → `parser/auth/schema` → `zod` (runtime import)

**Solution:**

- Zod schemas live in `parser/**/schema.ts` and export only schemas, never types
- Types derived from schemas are generated into `src/types/*.generated.ts` by zinfer — no runtime dependency on zod
- Hand-written shared types live in pure type modules, whose import closure contains no runtime modules at all, so even a bundler that resolves the full module graph finds nothing to include
- See the `schema-types` rule for details

## Code Generation and Derived-Data Safety

The SDK generates JavaScript (script expressions, rewritten sources) and derives
data (names, snapshots, caches) from user code. Failures in these paths must
surface at build time with a clear message, never as silently wrong output.

- Do not classify or transform function forms by matching regexes against
  `Function.prototype.toString()` output; parse the source with `oxc-parser`
  and decide from the AST.
- Validate generated code at the generation boundary: parse every generated
  script expression and every transformed source, and fail with the offending
  generated code and parse errors when it does not parse. A construct that must
  be rewritten during bundling must be detected when the rewrite could not be
  applied — do not rely on a runtime stub that throws after deploy.
- Enforce utility preconditions instead of assuming them (e.g. range-based
  source editing must reject overlapping ranges rather than corrupt output).
- When inserting a name derived from user configuration into a keyed record,
  reject duplicates with a descriptive error; never rely on last-write-wins.
  When adding a validation to one side of a symmetric pair (forward/backward
  relationships, diff/drift comparison), add or verify the mirrored side.
- When two code paths compare the same attribute set, derive both comparators
  from a single attribute list and declare intentional exclusions explicitly,
  so a newly added attribute cannot be silently skipped by one of them.
- If a stored artifact records an integrity hash, verify the hash when reading
  the artifact back; otherwise do not record it.

## CLI Command Design

Before adding a command or a positional argument, read
[CLI Command Design: Flags Over Positionals](../../docs/architecture.md#cli-command-design-flags-over-positionals).
