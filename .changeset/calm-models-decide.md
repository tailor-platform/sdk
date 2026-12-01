---
"@tailor-platform/sdk": patch
---

Internal refactor of `tailor workspace prune --expired`. Whether a workspace is deleted, including the comparison of its recorded expiry with the current time, is now decided in one place. Which workspaces are deleted, kept, or skipped, and what `prune`, `workspace get`, and `workspace list` print, are unchanged. The published CLI is about 110 KB larger because it now bundles the library that runs the deletion decision.
