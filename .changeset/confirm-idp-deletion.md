---
"@tailor-platform/sdk": patch
---

`tailor deploy` now asks before it deletes an IdP. Renaming an IdP, or removing it from the config, deletes it with all its user accounts and passwords, which a later deploy does not bring back, and `deploy` did so without asking, also with `--json` and without a terminal.

A `tailor deploy` that deletes an IdP now fails in CI, without a terminal, or with `--json`, unless you pass `--yes`. `deploy()` and `apply()` without `confirm` stop with `DEPLOY_CONFIRMATION_REQUIRED`, and a `confirm` that refuses the deletion stops them with `DEPLOY_CANCELLED`. A deploy that passes `--yes`, as the workflows that `tailor setup ci` generates do, still deletes the IdP without asking. `tailor deploy --dry-run` lists the deletion under `Confirmation required on apply:`, and in `confirmations` with `--json`. `tailor tailordb migration test`, which accepts these confirmations, now also warns about an IdP that it deletes from its `--target-workspace-id` workspace.
