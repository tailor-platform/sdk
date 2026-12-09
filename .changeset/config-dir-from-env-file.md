---
"@tailor-platform/sdk": patch
---

The CLI now finds your stored logins, profiles, crash reports, and query history under an `XDG_CONFIG_HOME` that an env file sets: one loaded by `--env-file` or `--env-file-if-exists` (also when you run a CLI plugin directly), or by code that loads an env file through `@tailor-platform/sdk/cli` (`loadEnvFiles`, `loadEnvFilesFromArgv`) before calling its functions that use your login. Before, the env file's value was ignored and `~/.config` was used, so such an env file now switches which login the command uses. An `XDG_CONFIG_HOME` exported in your shell still takes precedence over the env file. A relative `XDG_CONFIG_HOME` is now ignored, as the XDG Base Directory spec requires; env files expand neither `~` nor `$HOME`, so write an absolute path.
