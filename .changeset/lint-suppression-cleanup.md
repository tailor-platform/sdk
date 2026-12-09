---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-function-ui": patch
---

The `Client` mock that `mockTailordb()` and `mockTailordbWithPGlite()` install now types `this` as the mock client instead of `any`, and `createStandardSchema` from `@tailor-platform/sdk/test` accepts any field schema that has a `parse` method.
