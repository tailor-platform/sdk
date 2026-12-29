---
"@tailor-platform/sdk": patch
---

Stop failing a build with `UNRESOLVED_IMPORT` for an import of a Node.js built-in that bundling removes because nothing uses it. `tailor deploy` refused every plugin executor that imports `withPluginContext` from `@tailor-platform/sdk/plugin`, as the custom plugin docs show. `tailor function run`, `tailor workflow run`, `tailor architecture export`, `tailor tailordb migration test` and `validate`, and the matching functions of `@tailor-platform/sdk/cli` accept such imports too. A built-in that the function uses still fails the build. The soft-delete plugin in the docs now sets the permissions of its tables, so `tailor generate` accepts it.
