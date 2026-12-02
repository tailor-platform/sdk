---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/config-to-workspace`, run by `tailor upgrade`, rewriting the input of a workflow or job. An object with a `kind` such as `"function"` or `"graphql"` that is only the input of `.start()`, `.startWorkflow()`, or `.execJobFunction()`, inline or through variables of the same file, no longer gets its `invoker` rewritten or an `appName` added. An object that is an input and may be an operation too, such as a variable the file also uses in any other way, is reported instead of being rewritten, and so is an `invoker` under an `operation` key of an input or in a variable that is both input and options. The options of `.start()` are still rewritten, unless the same name is also used in an input.
