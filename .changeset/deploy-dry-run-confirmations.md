---
"@tailor-platform/sdk": minor
---

`tailor deploy --dry-run` and `apply({ dryRun: true })` now list everything applying the plan would ask to confirm. The `--json` output has a new `confirmations` array, empty when applying asks nothing. Each entry has `type`, `resourceType`, and `name`, and `type` is one of `delete`, `replace`, `migrationCheckpointReset`, `missingDependentApp`, `ownerConflict`, `unmanaged`, or `takeover`. Before this change, deleting a TailorDB table or another resource that needs confirmation appeared only in `changes`, so it could not be told apart from a deletion that needs none. The text plan on stdout lists the same items under `Confirmation required on apply:`. The plan that `tailor deploy`, `tailor tailordb migration test`, and `apply()` print when they apply no longer lists unmanaged resources, owner conflicts, or workspace takeovers, since the confirmation prompts that follow it list them.
