---
"@tailor-platform/sdk": minor
---

**Breaking change**: `deploy()` and `apply()`, exported from `@tailor-platform/sdk/cli`, now return what the deploy did instead of `undefined`, told apart by `status`: an applied deploy returns the object `tailor deploy --json` prints, including `applications` with or without JSON output; a dry run returns the plan `tailor deploy --dry-run --json` prints, with `status: "dryRun"`; a build-only run returns its bundles with `status: "buildOnly"`. The result types `DeployResult`, `AppliedDeployResult`, `DryRunDeployResult`, and `BuildOnlyDeployResult`, and `BuildOnlyDeployOptions`, the options type of `deploy({ buildOnly: true })`, are exported.

`tailor deploy --json` also lists the applied `changes`, the plan's warnings in `warnings`, and custom domain `notes`, as a dry run lists them, and `tailor deploy --dry-run --json` adds `"status": "dryRun"`. `DEPLOY_RESULT_LOAD_FAILED` carries the workspace the resources were applied to as `context.workspaceId`.

`remove()` and `tailor remove --json` also list the resources the removal deleted in `removed`, each with its `resourceType`, `name`, and, for a resource inside a namespace such as a TailorDB table, `namespace`. The type `RemovedResource` is exported.

What to check when upgrading:

- `deploy()` without JSON output now loads the deployed applications after applying, as `tailor deploy --json` does. When that fails, it rejects with `DEPLOY_RESULT_LOAD_FAILED` after the resources were applied; deploy again to load the applications. The second deploy applies nothing, so its `changes` is empty.
- `deploy({ buildOnly: true })` still resolves to the bundles. TypeScript code that passes `buildOnly` as a `boolean`, such as in an options object built beforehand, or relies on `TAILOR_DEPLOY_BUILD_ONLY`, and reads `bundledScripts` no longer compiles: check `result.status === "buildOnly"` first.
- A typed mock such as `vi.mocked(deploy).mockResolvedValue(undefined)` no longer compiles: resolve it with a result object.
- Code that tells a build-only run apart by checking the result for `undefined` must check `status` instead.
- A `RemoveResult` built in TypeScript, such as the value a typed mock of `remove()` resolves to, no longer compiles without `removed`.
- The `warnings` of an applied deploy, which listed only the labels the deploy could not write, now lists the plan's warnings before them, such as a secret skipped for having no value with `ignoreNullishValues`. Code that reads every entry as a label it could not write must check `type`.
