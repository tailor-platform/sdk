---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/config-to-app` and `v3/config-to-workspace`, which `tailor upgrade` runs, leaving out, without a word, a config with a file name other than `tailor.config.*`, unless a script or workflow step named its path without a `cd` first. They now follow a `cd <dir>` before `tailor deploy -c <file>` or `TAILOR_CONFIG_PATH` in a script or workflow step, on its own line too, and report every other file that calls `defineConfig()`. When they cannot read where the `cd` goes, such as `cd "$APP_DIR"` or a `cd` in an `if`, they no longer merge the configs with the same names in the directory the command starts in: they leave the configs the command may deploy together as they are and report them
