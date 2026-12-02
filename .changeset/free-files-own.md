---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/config-to-workspace`, run by `tailor upgrade`, rewriting the input of a workflow or job. An object with a `kind` such as `"function"` or `"graphql"` that is only the input of `.start()`, `.startWorkflow()`, or `.execJobFunction()`, inline or through a variable, no longer gets its `invoker` rewritten or an `appName` added. One that may also be used as an operation, such as a variable that is also passed elsewhere, is reported instead of being rewritten. The options of `.start()` are still rewritten.
