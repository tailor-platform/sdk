---
"@tailor-platform/sdk": minor
---

**Breaking change**: `WORKSPACE_CREATE_OPTIONS_REQUIRED` and `WORKSPACE_CREATE_FLAG_REQUIRED` from `tailor deploy` and `deploy()` list the workspace creation options by option name (`workspaceName`, `workspaceRegion`) in `error.context.missingOptions` and `error.context.options`, instead of by flag (`--workspace-name`, `--workspace-region`). A script that reads these values from the JSON error must compare them with the option names.

The errors and warnings that the programmatic API reaches name the option beside the flag, such as `` `namespace` / `--namespace` ``: the errors of `query()`, `TAILORDB_TABLE_NAMESPACE_AMBIGUOUS` from `truncate()`, `EVENT_SUBSCRIPTION_OWNER_NOT_FOUND` from `deploy()`, `MACHINE_USER_REQUIRED` from `getMachineUserToken()`, the two `WORKSPACE_CREATE_*` errors, and the warnings about a removed nested-field member that suggest `renames` / `--rename`.
