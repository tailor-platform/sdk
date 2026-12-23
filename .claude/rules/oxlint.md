---
paths:
  - "**/*.test.ts"
  - "**/*.test-d.ts"
  - "**/*.test.js"
  - "packages/**/test-helpers/**/*.ts"
  - "packages/**/test-helpers.ts"
  - "packages/*/vitest.*.ts"
  - "packages/sdk/e2e/**/*.ts"
  - "**/.oxlintrc.json"
  - "oxlint*.json"
---

# Oxlint Exceptions and Options

`pnpm lint` at the repository root runs three oxlint passes: each package's `lint` script, the tooling pass over `.agents/skills`, `.github/scripts`, and `scripts` (`pnpm lint:tooling`), and the Vitest pass (`pnpm lint:vitest`).

- Put a Vitest rule exception in an `overrides` entry of `oxlint.vitest.json`. The package and tooling passes do not run the Vitest rules and fail on a disable directive that suppresses nothing, so every `vitest/*` disable directive fails them.
- Set an in-repo package's oxlint `options` in a config that package configs extend, such as `oxlint.shared.json`. A run from a parent directory without `--config`, such as the repository root or an editor's workspace, fails to parse a package `.oxlintrc.json` that sets its own `options`, and ignores the `options` a package config gets through `extends`.
- Set `plugins` in every in-repo oxlint config to the plugins that config adds to those it extends, `[]` when it adds none. `extends` merges plugin lists, and a config without the field, extended or not, brings in oxlint's default set, including `oxc`.
