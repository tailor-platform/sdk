---
"@tailor-platform/sdk": patch
---

`tailor <plugin>` now passes the plugin the workspace and login of the profile named with `-p` however it is written, including `-pNAME` and `-yp NAME`; these spellings used to fall back to `TAILOR_PLATFORM_PROFILE` or the current login. The notification banner reads the profile the same way, and no longer takes the value of `--envFile`, `--envFileIfExists`, or `-je` for the command being run.
