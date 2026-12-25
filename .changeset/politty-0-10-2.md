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

Update `@politty/zod` to 0.10.2. An option given without a value (`--name`, `--limit`) or with an empty number value (`--limit=`) now fails with exit code 2 and a clear message before the command runs. Only number options were affected before: they were read as `1` or `0` by a coercing schema, while a string option already failed with exit code 2 and only its message changes. CLI plugins built on `defineCommand` from `@tailor-platform/sdk/cli` get the same check.
