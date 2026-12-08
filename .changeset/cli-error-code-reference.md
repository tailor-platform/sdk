---
"@tailor-platform/sdk": patch
---

Document every CLI error code: the new [CLI Error Codes](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/cli/error-codes.md) page lists each `error.code` the `tailor` CLI reports and what it means. A plugin's `PluginValidationError` with an empty `code` now shows `Error [CLI_ERROR]:` in plain output as well, matching the `CLI_ERROR` that JSON output already reported.
