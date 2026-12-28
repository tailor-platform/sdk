---
"@tailor-platform/sdk": minor
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-studio": patch
---

**Breaking change**: a command that uses a workspace now stops with `PROFILE_WORKSPACE_CONFLICT` when `-p` / `--profile` is passed without `-w` / `--workspace-id` and `TAILOR_PLATFORM_WORKSPACE_ID` names another workspace than the profile's. Until now the variable won without a word: with production in the variable, `tailor tailordb truncate --all -p staging` truncated production. The same goes for the functions of `@tailor-platform/sdk/cli` that get a `profile` without a `workspaceId`, and for the `onDeployed` hooks and frontend `build` functions that call them or run `tailor` with `-p`; only a function that such a hook or `build` function calls with the deploy's own `profile` works on the deployed workspace instead. The error names both workspaces, and the env file when a loaded one holds the variable's value. To choose the workspace, pass `-w` (`workspaceId`); to use the profile's, unset the variable. A profile from `TAILOR_PLATFORM_PROFILE` does not stop a command: the variable keeps its precedence over it. `tailor studio` and `tailor function ui` with `-p` still work on the profile's workspace.

- In a command or function that uses a workspace, a profile passed with `-p` (`profile`) and without `-w` (`workspaceId`) that does not exist now fails with `PROFILE_NOT_FOUND` also when the variable and `TAILOR_PLATFORM_TOKEN` are set.
- In a script that passes `workspaceId` or `profile` to `deploy()`, a function of `@tailor-platform/sdk/cli` that an `onDeployed` hook or a frontend `build` function calls without either, or with the deploy's own `profile` alone, now works on the deploy's workspace, also when `TAILOR_PLATFORM_WORKSPACE_ID` names another one. This changes such a call without the variable too: in a hook of `deploy({ workspaceId, profile })`, `truncate({ profile, all: true })` emptied the profile's workspace until now, and now empties the deployed one. To reach the profile's workspace, pass its ID as `workspaceId`.
- `tailor api` stops when the selected workspace cannot be used, instead of sending the request without a workspace ID.
- `tailor auth status` still reports the workspace of the variable, and now warns (`profileWorkspaceConflict`) when other commands would stop.
- An empty `TAILOR_PLATFORM_WORKSPACE_ID` counts as unset for `--workspace-id` too, so `-p` works with it.
