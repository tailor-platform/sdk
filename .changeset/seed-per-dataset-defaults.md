---
"@tailor-platform/sdk": minor
"@tailor-platform/sdk-plugin-seed": minor
---

`seedPlugin` now accepts `directoryOptions` and `defaults`, so a project sets the seed defaults once instead of repeating flags in every script. `directoryOptions: { master: { upsert: true } }` makes `tailor seed apply` upsert, and `tailor seed validate` require an `id` in, the rows of `master/` only. `defaults` sets `upsert`, `truncate`, `skipIdp` and `noBase` for every run. A flag still wins: `--upsert=false`, `--truncate=false`, `--skip-idp=false` and `--no-base=false` turn a configured default off for one run.
