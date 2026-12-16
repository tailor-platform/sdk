---
"@tailor-platform/sdk": patch
---

Errors that named only a flag of a `tailor` command also name the option of the `@tailor-platform/sdk/cli` function that takes it. `createProfile()` with `machineUserOverride: "deny"` and no `machineUser`, and `tailor profile create --machine-user-override deny` without `--machine-user`, reject with `` `machineUserOverride: "deny"` / `--machine-user-override deny` requires `machineUser` / `--machine-user`. `` A `workspaceId`, `organizationId`, or `folderId` that is not a UUID gets `OPTIONS_INVALID` with a message such as `` `workspaceId` / `--workspace-id` must be a valid UUID ``, where it said `workspace-id must be a valid UUID`. The suggestion of `RPC_UNAUTHENTICATED` and `RPC_PERMISSION_DENIED`, which every command and function that calls the Platform can report, asks to run `tailor auth status` with the failed call's profile (`profile` / `--profile`) and environment, where it asked to pass the same `--profile` and `--env-file` options.
