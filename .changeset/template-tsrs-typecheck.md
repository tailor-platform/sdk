---
"@tailor-platform/create-sdk": patch
---

The `create-sdk` templates now type-check with `tsrs --noEmit` instead of `tsc --noEmit`. The `content-mapper` template also lints with tsrs-lint as the type-aware backend: its `lint` and `lint:fix` scripts run `cross-env TSRS_LINT_RUN_EXTERNAL_CODE=1 oxlint --type-aware`, and its `typecheck` script runs `tsrs --runExternalCode --noEmit`. It drops `oxlint-tsgolint` and adds `tsrs` and `cross-env`, which keeps the scripts working on Windows. The template's type test now reads the missing `env` key with `void env.missing;` instead of assigning it to a variable, so the type-aware lint no longer reports `no-unsafe-assignment` on it.
