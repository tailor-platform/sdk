---
"@tailor-platform/sdk": patch
---

Add a "Deploying to Production" guide (`docs/deploying-to-production.md`): how to deploy a change to a workspace whose records must be kept, which commands need the owner's approval, and how to confirm the deploy landed. The `tailor` agent skill points to it. The TailorDB docs now say that changing a serial field's `start` restarts its numbering, and that a migration script filling a serial field needs a `start` above the highest number the field holds after the script, or values the sequence never produces. The `deploy` reference now says that `--dry-run` prints its confirmations to stderr, and that its `--json` output lists most deletions and replacements only in `changes`.
