---
"@tailor-platform/sdk": minor
---

**Breaking change**: `deploy()` and `apply()`, exported from `@tailor-platform/sdk/cli`, no longer print their plan, progress, or result, and no longer ask anything at the terminal. They report their steps through the new `onProgress` option, with events typed `DeployProgressEvent`, and `tailor deploy` prints the same plan, progress, and result lines as before, except that it prints the files it finds and bundles only with `--verbose` and gives the `--no-schema-check` hint for `MIGRATION_REMOTE_DRIFT` in the error's suggestion. Warnings and errors, and what plugins' `onDeployed` hooks log, still go to stderr. An error that `onProgress` throws, or a rejection of a promise it returns, is logged as a warning, once per call, and does not change what the deploy does or returns.

- When the plan needs a confirmation, such as deleting, replacing, or taking over resources, `deploy()` calls the new `confirm` option with the plan and applies it only when `confirm` returns true. Without `confirm`, it stops with the new error code `DEPLOY_CONFIRMATION_REQUIRED` before applying the changes that need confirmation, and lists them in `context.confirmations`. When `confirm` returns false, it stops with `DEPLOY_CANCELLED`. Passing `confirm` together with the deprecated `yes: true` stops with the new error code `DEPLOY_OPTIONS_CONFLICT`.
- It no longer asks which workspace to deploy to, whether to create one, or whether an app directory moved. It stops with the errors `tailor deploy` gives outside a terminal, such as `WORKSPACE_SELECTION_REQUIRED` and `APP_ID_NOT_RECORDED`. Its workspace errors, such as `WORKSPACE_SELECTION_REQUIRED`, no longer carry a `tailor deploy` rerun as `next`.
- `confirm: () => true`, `validate`, and `cache` replace the `yes`, `noValidate`, and `noCache` options, which still work and are deprecated; the `v3/cli-option-names` codemod rewrites them. `configPath` also takes an array of config paths.
- The result of an applied deploy, which `tailor deploy --json` also prints, gains `workspaceCreated: true` when the deploy created its workspace, `reclaimedWorkflowRuns` with the number of finished `workflow run` runs whose resources it removed, `appIdChanges` with the app ids it generated, kept, or moved, and, in `warnings`, a `migrationNotice` entry for each warning a TailorDB migration's run raised.
- The applied, dry-run, and build-only results list a `typeDefinitionsFailed` entry in `warnings` for each config whose type definitions the deploy could not generate; the deploy goes on without them.
- Errors that `deploy()` can stop with name the option beside the flag, such as `workspaceId` / `--workspace-id` and `migrationSkipSteps` / `--migration-skip-steps`.
- `ConfirmDeployPlan`, `DeployPlan`, `DeployProgressEvent`, `DeployBuildProgressEvent`, `DeployWorkspaceProgressEvent`, `DeployApplyProgressEvent`, `DeployWorkspaceSelection`, and `DeployWorkspaceSummary` are exported.

What to check when upgrading:

- A `deploy()` call whose plan needs a confirmation and that passes neither `confirm` nor `yes: true` now stops with `DEPLOY_CONFIRMATION_REQUIRED`, where it asked at a terminal and failed because it could not ask elsewhere. Pass `confirm`, such as `confirm: () => true`.
- A script that relied on `deploy()` to ask for the workspace, or to print its plan and progress, must pass `workspaceId` and read the result or `onProgress` events instead.
