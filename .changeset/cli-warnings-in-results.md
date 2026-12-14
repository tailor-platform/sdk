---
"@tailor-platform/sdk": minor
---

The programmatic API calls from `@tailor-platform/sdk/cli` that change something return what they warned about in `warnings`: `deploy()`, `remove()`, `truncate()`, `generate()`, `migrateGenerate()`, `createWorkspace()`, `rotateMachineUserSecret()`, `rotateIdPClientSecret()`, and `resyncIdPClientSecret()`. The `--json` output of their commands includes the same list. Each warning has a `type`, listed under Warning Types in the [error codes reference](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/cli/error-codes.md#warning-types), and a `message`; most also have a `suggestion` and the facts behind them in `context`. `collectWarnings()` collects the warnings of any call, such as `listMachineUsers()`, and a call that fails carries the warnings it reported before failing in `error.context.warnings`, which the JSON error of `tailor deploy` and `tailor tailordb migration test` also shows. The types `CLIWarning`, `CLIWarningType`, `CollectedWarnings`, and `DeployRunWarning` are exported.

`deploy()` now lists in `warnings` everything it warned about, such as a TailorDB migration that it could not fully roll back, a replication destination that is not ready, or a workspace selection it could not save, after the plan's warnings and the labels it could not write. A migration's warning notices and the type definitions it could not generate are entries of `warnings` too, with `type: "migrationNotice"` and `type: "typeDefinitionsFailed"`. Code that reads `warnings` must check `type`.

`migrateGenerate()` and `tailor tailordb migration generate --json` list the changes of each migration that can lose data in `dataLossWarnings`.
