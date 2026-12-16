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

## Module Boundaries

Read these sections of Architecture before you make a change listed below: [Overview](../../docs/architecture.md#overview), [Import Boundaries](../../docs/architecture.md#import-boundaries), [Schema/Types Separation](../../docs/architecture.md#schematypes-separation-zod-bundling-prevention), [Parser as Intermediary](../../docs/architecture.md#parser-as-intermediary), [CLI Command Boundaries](../../docs/architecture.md#cli-command-boundaries), and [CLI Layers](../../docs/architecture.md#cli-layers). They set what each module may import, the pure type modules that hold the types that layers share, and the exceptions.

- Add an import in `configure/`, including a package such as `zod` or a `utils/` module
- Add an import from one of `configure`, `parser`, `cli`, `plugin`, and `src/types/` into another, or across CLI layers or command directories
- Add or move a type another layer uses
- Change `local/import-boundaries`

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
