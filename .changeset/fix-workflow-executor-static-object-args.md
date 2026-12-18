---
"@tailor-platform/sdk": patch
---

Fix workflow executors with non-empty static object `args`, such as `args: { reportType: "summary" }`, failing on every trigger with `SyntaxError: Unexpected token ':'` before the workflow started. Redeploy to fix existing executors: `tailor deploy`, `tailor tailordb migration test`, and `deploy()` from `@tailor-platform/sdk/cli` now send the object.
