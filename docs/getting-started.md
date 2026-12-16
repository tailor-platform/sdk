# Getting Started

Guide for new SDK contributors.

## Prerequisites

- **Node.js** 22 (>= 22.22.2), 24 (>= 24.15.0), or >= 26
- **pnpm** (version pinned by `packageManager` in root `package.json`)
- **GPG key** for commit signing (enforced by Lefthook post-commit hook)

## Setup

```bash
git clone https://github.com/tailor-platform/sdk.git
cd sdk
pnpm install
pnpm build
```

## Key Commands

| Command             | Description                                                                |
| ------------------- | -------------------------------------------------------------------------- |
| `pnpm build`        | Build all packages                                                         |
| `pnpm test`         | Run all tests                                                              |
| `pnpm typecheck`    | Type-check all packages                                                    |
| `pnpm lint`         | Run every lint pass                                                        |
| `pnpm lint:fix`     | Run every lint pass and apply fixes                                        |
| `pnpm format`       | Format all files                                                           |
| `pnpm format:check` | Check formatting                                                           |
| `pnpm check`        | Build, generate, format, and every `check:*` script in root `package.json` |
| `pnpm generate`     | Run code generation                                                        |

In `packages/sdk/`:

| Command                     | Description                                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm test`                 | Run all tests                                                                            |
| `pnpm test path/to/test.ts` | Run specific test file                                                                   |
| `pnpm test -t "pattern"`    | Run tests matching pattern                                                               |
| `pnpm build`                | Build SDK                                                                                |
| `pnpm docs:check`           | Verify CLI docs match commands, and the `tailor` skill's docs page list matches the docs |
| `pnpm docs:update`          | Regenerate CLI docs and the `tailor` skill's docs page list                              |

After `pnpm docs:update` changes the `tailor` skill, run `bash .github/scripts/sync-skills.sh` at the repository root to copy it to `skills/`.

The native compiler check is `pnpm typecheck:rs`; `pnpm typecheck` uses stable TypeScript.

## Example App

`example/` is used for development testing and CI validation.

```bash
cd example
pnpm generate        # Generate types
pnpm deploy          # Deploy to platform (requires workspace)
pnpm test            # Run generator tests
pnpm test:e2e        # Run E2E tests (requires deployed workspace)
```

## Pre-commit Hooks

[Lefthook](https://lefthook.dev/) runs on every commit (see [`lefthook.yml`](../lefthook.yml)):

1. **Format** — Check staged files with oxfmt
2. **Build & Generate** — Rebuild the packages that `example/` and the create-sdk templates depend on, then run code generation
3. **Lint** — Run standard and Vitest-specific oxlint passes, plus create-sdk template lint
4. **Typecheck** — Run tsrs
5. **Knip** — Detect unused dependencies and exports
6. **Changed packages** — Run `lint`, `typecheck`, and `knip` (where defined) in each package under `packages/` with staged changes, except the SDK

Steps 2–5 run as separate jobs in this order, only when staged files include `.ts`/`.js`, and stop at the first failing job. Step 6 runs after them whenever staged files are under `packages/`, even if one of them failed, and stops at its own first failing job.

Post-commit verifies GPG signature.

Hooks print only a summary when they pass; a failing job prints its full output. Set `LEFTHOOK_OUTPUT=meta,summary,skips,execution` to see every job's output.

To customize hooks locally, create `lefthook-local.yml` (gitignored).
