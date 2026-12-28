---
"@tailor-platform/sdk": minor
---

`tailor.config.ts` and the files it loads can now read which workspace a command targets. While a command that takes `--workspace-id` runs, `TAILOR_PLATFORM_WORKSPACE_ID` holds the ID of that workspace, also when `-w`, a profile, or the saved selection of `tailor deploy` named it. [Choosing values by workspace](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/multi-environment.md#choosing-values-by-workspace) shows a config that picks its values this way. `deploy()` and the other functions of `@tailor-platform/sdk/cli` do not set the variable: a script that calls them sets it itself.
