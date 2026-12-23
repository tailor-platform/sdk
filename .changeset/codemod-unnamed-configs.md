---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/config-to-app` and `v3/config-to-workspace`, which `tailor upgrade` runs, leaving out, without a word, a config with a file name other than `tailor.config.*`, unless a script or workflow step named its path without a `cd` first. They now follow a `cd <dir> &&` before `tailor deploy -c <file>` or `TAILOR_CONFIG_PATH` in a script or workflow step, and report every other file that calls `defineConfig()`
