---
"@tailor-platform/sdk": patch
---

Internal refactor of `tailor workspace prune --expired`. Which workspaces are deleted, kept, or skipped, and what the command prints, are unchanged. The published CLI is about 110 KB larger because it now bundles the library that runs the deletion decision.
