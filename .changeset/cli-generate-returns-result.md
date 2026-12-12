---
"@tailor-platform/sdk": minor
---

**Breaking change**: `generate()`, `generateUserTypes()`, and `generateWorkspaceUserTypes()`, exported from `@tailor-platform/sdk/cli`, now return what they generated instead of `undefined`. `generateUserTypes()` and `generateWorkspaceUserTypes()` return whether they wrote the type definitions: the path they wrote, or why they did not, either because `tsconfig.json` enables the content mapper (with the old file that is no longer updated, when one exists) or because generating them failed (with the error, which they still log instead of throwing). `generate()` returns that result as `typeDefinitions`, and the `files` the plugins generated, each with the plugin, its path, and whether it was written. `tailor generate --json` prints the same result. The types `GenerateResult`, `GeneratedPluginFile`, `GenerateUserTypesResult`, `GenerateUserTypesOptions`, and `GenerateWorkspaceUserTypesOptions` are exported.

What to check when upgrading:

- TypeScript code that types these functions as returning `Promise<void>`, such as a function type `() => Promise<void>` or a typed mock like `vi.mocked(generate).mockResolvedValue(undefined)`, no longer compiles: drop the annotation, or resolve the mock with a result object.
