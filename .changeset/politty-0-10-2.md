---
"@tailor-platform/sdk": patch
"@tailor-platform/create-sdk": patch
"@tailor-platform/sdk-codemod": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Update `@politty/zod` to 0.10.2. A string or number option given without a value (`--name`, `--limit`) or with an empty number value (`--limit=`) now fails with exit code 2 before the command runs, instead of being read as `true` and converted to `1` or `0` by a coercing schema. CLI plugins built on `defineCommand` from `@tailor-platform/sdk/cli` get the same check.
