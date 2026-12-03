---
"@tailor-platform/sdk": minor
---

Seed schema files that `tailor generate` writes for tables a plugin generates now pass TypeScript type checking. Rerun `tailor generate` to rewrite the existing files.

`@tailor-platform/sdk/test` adds `createSeedSchemaType`, which builds the field schema a seed row is validated against from a table, and `createTailorDBHook` and `createStandardSchema` now accept the table `getGeneratedTable` returns.
