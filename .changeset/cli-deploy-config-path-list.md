---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": minor
---

Passing several configs to `deploy()` from `@tailor-platform/sdk/cli` as one comma-separated `configPath` string is deprecated: pass an array. `tailor deploy --config` and `TAILOR_CONFIG_PATH` keep splitting on commas.

`v3/cli-option-names` also rewrites a comma-separated `configPath` string of `deploy()` and `apply()` into an array, and its reports on options it cannot see say how to change one.
