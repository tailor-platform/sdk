---
"@tailor-platform/sdk": patch
---

`tailor deploy` now asks before it deletes a workflow whose executions have not ended. Renaming a workflow, or removing it from the config, deletes it with all its executions, including the ones that run, wait, or are pending, and `deploy` did so without saying it. The question, and the plan of `--dry-run`, name the workflow and how many of its executions have not ended when the plan is made, or say that their number is unknown when it cannot be read, which a `workflowExecutionsNotCounted` warning explains. A workflow that has no such execution is still deleted without a question.

A `tailor deploy` that deletes such a workflow now fails in CI, without a terminal, or with `--json`, unless you pass `--yes`. `deploy()` and `apply()` without `confirm` stop with `DEPLOY_CONFIRMATION_REQUIRED`, and a `confirm` that refuses the deletion stops them with `DEPLOY_CANCELLED`. A deploy that passes `--yes`, as the workflows that `tailor setup ci` generates do, still deletes the workflow without asking. `tailor deploy --dry-run` lists the deletion under `Confirmation required on apply:`, and in `confirmations` with `--json`, where `openExecutions` holds the number. `tailor tailordb migration test`, which accepts these confirmations, now also warns about such a workflow that it deletes from its `--target-workspace-id` workspace.
