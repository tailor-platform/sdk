---
"@tailor-platform/create-sdk": patch
---

The Vitest config of the `executor`, `generators`, `resolver`, `tailordb`, and `workflow` templates now has `tailorRuntime()` in its `unit` project instead of at the root. On Vitest 5, the tests of another project, such as E2E tests, can then import helpers that use `node:*` modules. In a project made from an earlier template, move `plugins: [tailorRuntime()]` into each project that sets `environment: "tailor-runtime"`.
