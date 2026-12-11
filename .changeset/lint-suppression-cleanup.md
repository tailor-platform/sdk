---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: The `Client` mock that `mockTailordb()` and `mockTailordbWithPGlite()` install now types `this` as the mock client instead of `any`, so each entry of `Client.mock.contexts` has that type. Code that reads or sets a property the mock client does not declare on such an entry no longer compiles; cast the entry to the type you expect.
