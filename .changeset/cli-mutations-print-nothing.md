---
"@tailor-platform/sdk": minor
---

**Breaking change**: more functions exported from `@tailor-platform/sdk/cli` no longer print or ask anything; read their results or pass `onProgress` instead. The `tailor` commands print the same lines as before.

- `remove()` no longer prints the resources it removes: read `removed`.
- `truncate()` no longer prints a line per namespace or table: pass `onProgress`, with events typed `TruncateProgressEvent`. `TRUNCATE_TARGET_REQUIRED` and `TRUNCATE_OPTIONS_CONFLICT` name the options beside the flags, such as `all` / `--all`.
- `generate()` no longer prints the type definitions it wrote or a line per plugin: pass `onProgress`, with events typed `GenerateProgressEvent`, or read the result. `generateUserTypes()` and `generateWorkspaceUserTypes()` no longer print or log anything, including a failure: read the result.
- `loadTailorDBNamespaces()` and `loadSeedContext()` no longer print the type definitions they generate: read the new `typeDefinitions` field.
- `deployStaticWebsite()` no longer prints its upload progress by default: pass an options object with `onProgress` as its fifth argument, with events typed `StaticWebsiteDeployProgressEvent`. Its boolean fifth argument is deprecated, and `true` still prints the progress until v3 removes it; the `v3/cli-static-website-show-progress` codemod reports the calls that pass it. The result gains `fileCount`.
- `planAppIds()` no longer asks at a terminal whether an app directory moved: pass `confirmMove`, which receives an `AppIdMove`. Without it, it stops with `APP_ID_NOT_RECORDED`, as it did outside a terminal. `planAppIds()`, `removeAdoptedConfigIds()`, and `ensureConfigId()` no longer print the app ids they generate, keep, move, or write: read `recorded`, `movedToLock`, and the `ensureConfigId()` result.
- `rotateIdPClientSecret()` returns `replacedByConcurrentRotation: true` when another rotation replaced the client's secret while it ran, besides warning about it.
- `IDP_CLIENT_VAULT_UNREFERENCED` from `rotateIdPClientSecret()` and `resyncIdPClientSecret()` no longer carries a rerun as `next`. It and `IDP_CLIENT_VAULT_NAME_MISMATCH` name `vaultName` beside `--vault-name`, `WORKSPACE_ORGANIZATION_REQUIRED` names `organizationId` beside `--organization-id`, and `MACHINE_USER_REQUIRED` names `machineUser` beside `--machine-user`.
- `canPrompt()`, `AppIdMove`, `AppIdMoveConfirmation`, `DeployStaticWebsiteOptions`, `GenerateProgressEvent`, `StaticWebsiteDeployProgressEvent`, and `TruncateProgressEvent` are exported.

The `tailor` commands that load the config's files, such as `tailor deploy`, `tailor generate`, and `tailor tailordb migration generate`, print the lines about the files they find and bundle only with `--verbose`.
