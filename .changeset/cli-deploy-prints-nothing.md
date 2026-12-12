---
"@tailor-platform/sdk": minor
---

**Breaking change**: `deploy()` and `apply()`, exported from `@tailor-platform/sdk/cli`, no longer print anything or ask anything at the terminal. They report their steps through the new `onProgress` option, with events typed `DeployProgressEvent`, and `tailor deploy` prints the same lines as before.

- When the plan needs a confirmation, such as deleting, replacing, or taking over resources, `deploy()` calls the new `confirm` option with the plan and applies it only when `confirm` returns true. Without `confirm`, it stops before applying anything with the new error code `DEPLOY_CONFIRMATION_REQUIRED`, which lists the confirmations in `context.confirmations`. When `confirm` returns false, it stops with `DEPLOY_CANCELLED`.
- It no longer asks which workspace to deploy to, whether to create one, or whether an app directory moved. It stops with the errors `tailor deploy` gives outside a terminal, such as `WORKSPACE_SELECTION_REQUIRED` and `APP_ID_NOT_RECORDED`, and these errors no longer carry a `tailor deploy` rerun as `next`.
- `confirm: () => true`, `validate`, and `cache` replace the `yes`, `noValidate`, and `noCache` options, which still work and are deprecated; the `v3/cli-option-names` codemod rewrites them. `configPath` also takes an array of config paths.
- The result of an applied deploy, which `tailor deploy --json` also prints, gains `workspaceCreated: true` when the deploy created its workspace, `reclaimedWorkflowRuns` with the number of finished `workflow run` runs whose resources it removed, and, in `warnings`, a `migrationNotice` entry for each warning a TailorDB migration's run raised.
- `ConfirmDeployPlan`, `DeployPlan`, `DeployProgressEvent`, `DeployBuildProgressEvent`, `DeployWorkspaceProgressEvent`, `DeployApplyProgressEvent`, `DeployWorkspaceSelection`, `DeployWorkspaceSummary`, `TailorDBMigrationProgressEvent`, `TailorDBMaintenancePhase`, `TailorDBMaintenanceReport`, and `TailorDBMigrationScriptTiming` are exported.

What to check when upgrading:

- A `deploy()` call whose plan needs a confirmation and that passes neither `confirm` nor `yes: true` now stops with `DEPLOY_CONFIRMATION_REQUIRED`, where it asked at a terminal and failed because it could not ask elsewhere. Pass `confirm`, such as `confirm: () => true`.
- A script that relied on `deploy()` to ask for the workspace, or to print its plan and progress, must pass `workspaceId` and read the result or `onProgress` events instead.
