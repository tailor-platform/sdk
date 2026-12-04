---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` (including `--dry-run` and `--no-schema-check`) planning a table or GraphQL permission update when the workspace differs from your definitions only in the order of permission policies or their conditions. A deploy that applies a migration changing a table's permissions, or `tailor tailordb migration sync` or `resolve`, leaves them in that order, so the next deploy reported an update even though nothing had changed.
