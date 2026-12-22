---
"@tailor-platform/sdk": patch
---

Fix the global `tailor.sandbox.*` types resolving to `any`. With `skipLibCheck: true` they accepted any value without an error, and with `skipLibCheck: false` type-checking failed with `TS2456`. Code that relied on the `any` may now report type errors.
