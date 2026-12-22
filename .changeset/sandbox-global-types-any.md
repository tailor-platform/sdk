---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: The global `tailor.sandbox.*` types no longer resolve to `any`. With `skipLibCheck: true` they accepted any value without an error, and with `skipLibCheck: false` type-checking failed with `TS2456`. Code that relied on the `any` may now report type errors: fix the reported values to match the types, adding a type annotation where TypeScript widens a literal to `string`, for example `const statuses: tailor.sandbox.SandboxStatus[] = ["RUNNING"]`.
