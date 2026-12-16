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

Update `@politty/zod` to 0.10.0. CLI plugins that import `defineCommand`, `runMain`, or `runCommand` from `@tailor-platform/sdk/cli` get the command changes in `@politty/zod` 0.8.0 and 0.8.1 ([release notes](https://github.com/toiroakr/politty/releases)), such as `--help` describing subcommands registered as loader functions.
