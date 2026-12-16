---
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-studio": patch
---

The Seed tab of `tailor studio` starts reading the seed files when Studio starts, base data first and then each dataset, instead of when the tab is first opened.

The tab also has an Apply button that runs `tailor seed apply` for the selected dataset against the profile selected in the header. It asks for confirmation naming the profile and its workspace, stays disabled without a profile, with unsaved changes, and for a read-only profile, and shows the command's output when it ends. When `defaults.truncate` is true in the `seedPlugin` options, the apply empties the target tables first and the confirmation asks for the profile name. Stopping Studio during an apply asks in the terminal whether to stop it or wait for it to finish.
