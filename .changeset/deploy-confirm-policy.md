---
"@tailor-platform/sdk": patch
---

`tailor deploy --yes` and `apply({ yes: true })` now print `Resetting these migration checkpoints (--yes flag specified)...` after listing the TailorDB migration checkpoints they reset, as they already did for their other confirmations. When applications recorded as depending on the deploy are missing, the `--yes` line now reads `Continuing without them, which turns publishing off (--yes flag specified)...` and is no longer a warning; this line also appears in `tailor tailordb migration test --target-workspace-id`. The warning listing those applications stays. `tailor remove --yes` prints `Removing all resources (--yes flag specified)...` without the ✔ mark, like `tailor deploy`. When a confirmation of `tailor deploy` or `tailor remove` is declined, the error's `message` now says only what was left undone, and its `suggestion` says how to go ahead: for most, run again and confirm, or pass `--yes`.
