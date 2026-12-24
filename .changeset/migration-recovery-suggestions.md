---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration sync`, `rebaseline`, and `test` no longer suggest a command that then refuses to run when the namespace holds a leftover or broken in-progress record. For a record of a migration the checkpoint already covers, they suggest a deploy instead of `migration resolve`; for a record that does not follow the checkpoint or cannot be read, they ask you to restore the changed labels. `migration status` no longer offers `migration sync` as the fallback for releasing maintenance mode next to such a leftover record, which `sync` refuses.
