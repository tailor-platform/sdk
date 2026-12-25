---
"@tailor-platform/sdk": patch
---

Fix the command that `tailor tailordb migration` suggests when a namespace holds a leftover or broken in-progress record. For a record of a migration the checkpoint already covers, `sync`, `rebaseline`, and `test` now say so and suggest a deploy, not `migration resolve`, which refuses such a record. For a record that does not follow the checkpoint, they and `resolve --maintenance` ask you to restore the changed label, and for one that cannot be read, `sync`, `rebaseline`, and `test` ask you to restore the in-progress labels. `migration status` no longer offers `migration sync` as the fallback for releasing maintenance mode next to a leftover record, which `sync` refuses. The deploy suggested for a leftover record now says that it also applies pending migrations, and `migration status` says what to restore when a record cannot be read or does not follow the checkpoint.
