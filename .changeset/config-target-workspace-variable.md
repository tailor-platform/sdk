---
"@tailor-platform/sdk": minor
---

**Breaking change**: While a command that takes `--workspace-id` runs, `TAILOR_PLATFORM_WORKSPACE_ID` holds the workspace it targets. Until now, the config and the commands a plugin runs saw only what the shell had set, so with `-w`, a profile, or the saved selection of `tailor deploy` they got nothing or the ID of another workspace. A project that names the workspace only with the variable, set in the shell or with `--env-file`, is not affected. Otherwise, check these before you deploy:

- The config reads the variable. It now gets the target's ID, so the next deploy can create, update, or delete resources that were deployed with other values: run `tailor deploy --dry-run` for the same workspace first. A config that throws for an ID it does not know now also stops for one named this way: add the ID.
- The config reads the variable, and you run `tailor tailordb migration test -w <workspace>`. The temporary workspace is deployed with the values for `<workspace>`, so a copy that `--keep` leaves also runs the schedules that these values enable.
- An `onDeployed` hook of a plugin, or the `build` function of a frontend, runs a `tailor` command with `-p`, or calls a function of `@tailor-platform/sdk/cli` with `profile`, to reach a workspace other than the deployed one. The variable takes precedence over a profile, so it now reaches the deployed workspace: pass `-w` or `workspaceId` instead.
- The config loads the variable from a file, such as with `dotenv` or `process.loadEnvFile()`, and you name the workspace with a profile, or run `tailor deploy` without naming it. The profile's workspace, or the one last selected for the config, now wins over the one in the file, so editing the file no longer changes where a plain `tailor deploy` goes: pass the file with `--env-file` instead.
- The config throws when the variable is unset, to refuse a deploy that names no workspace. `tailor deploy` now loads it with the ID of the workspace last selected for it and deploys there. To keep refusing, check the variable in the script that runs `tailor deploy`, before the command starts.
- The config has side effects. When nothing names the workspace, `tailor deploy` evaluates the config again if the workspace it resolves is not the one last selected for the config, or if the config throws for that one.
