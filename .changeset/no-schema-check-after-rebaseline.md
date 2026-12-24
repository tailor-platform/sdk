---
"@tailor-platform/sdk": patch
---

`tailor deploy --no-schema-check` now applies the migrations added after a `tailor tailordb migration rebaseline` in an environment that is still at the replaced checkpoint. It counted from the old number, so it skipped them and recorded them as applied. As without the flag, it first asks to reset the checkpoint to `0000`, so a run without a terminal needs `--yes`, and `deploy()` from `@tailor-platform/sdk/cli` needs `confirm`. It does not check that the tables match the new `0000`: run `tailor tailordb migration validate` first. In a workspace where an earlier version skipped migrations, run `tailor tailordb migration sync 0` and then `tailor deploy`, which runs every migration after `0000` again. `sync 0` deletes the tables that `0000` does not have, together with their data.

A deploy that resets such a checkpoint and applies no migration now also removes the record that `tailor tailordb migration resolve --maintenance` reads, instead of leaving it to the next deploy.
