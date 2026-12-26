---
"@tailor-platform/sdk": minor
---

**Breaking change**: While a command that takes `--workspace-id` runs, `TAILOR_PLATFORM_WORKSPACE_ID` holds the workspace it targets. Until now, the config and the commands a plugin runs saw only what the shell had set, so with `-w`, a profile, or the saved selection of `tailor deploy` they got nothing or the ID of another workspace. A project that names the workspace only with the variable is not affected. Otherwise, check these before you deploy:

- The config reads the variable. It now gets the target's ID, so the next deploy can create, update, or delete resources that were deployed with other values: run `tailor deploy --dry-run` for the same workspace first. A config that throws for an ID it does not know now also stops for one named this way: add the ID.
- The config reads the variable, and you run `tailor tailordb migration test -w <workspace>`. The temporary workspace is deployed with the values for `<workspace>`, so a copy that `--keep` leaves also runs the schedules that these values enable.
- An `onDeployed` hook of a plugin, or the `build` function of a frontend, runs a `tailor` command with `-p`, or calls a function of `@tailor-platform/sdk/cli` with `profile`, to reach a workspace other than the deployed one. It now stops with `PROFILE_WORKSPACE_CONFLICT`: pass `-w` or `workspaceId` instead. A command that such a function runs with the profile of the deploy itself also stops when the deployed workspace is not the profile's, because `-w` or `TAILOR_PLATFORM_WORKSPACE_ID` named another one: pass `-w` beside `-p`.
- The config has side effects. When nothing names the workspace, `tailor deploy` evaluates the config a second time once the workspace is known.
