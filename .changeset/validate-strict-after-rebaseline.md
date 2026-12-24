---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration validate --strict` now reports the unacknowledged data loss of every migration the next `tailor deploy` runs in a workspace whose checkpoint a rebaseline replaced. That deploy resets the checkpoint to `0000`, but the command compared each migration with the old checkpoint, so it passed a new migration whose number was not above it. For such a workspace, `migration validate` also reports a migration left in progress when the tables differ from the new baseline.
