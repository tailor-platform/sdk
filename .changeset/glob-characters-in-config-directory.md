---
"@tailor-platform/sdk": patch
---

Load the right files when the path of the config's directory contains characters that glob patterns give a meaning, such as `[` or `{`. Nothing changes in other directories.

- In a directory such as `app [old]` or `x {a,b}`, relative `files` patterns matched nothing, so `tailor generate`, `tailor deploy`, and the other commands that load these files found no tables, resolvers, executors, workflows, or HTTP adapters, or loaded files from the current directory instead.
- In a directory such as `{a}`, `!` patterns and `ignores` did not exclude the files they match.
- `tailor workflow run` now also finds the file's jobs when the config is in a directory such as `x {a,b}`.

The next `tailor deploy` from such a directory creates the resources that were left out. It deletes the ones an earlier deploy created from files that should have been excluded or from the wrong directory, and a deleted table loses its data. Check the plan with `tailor deploy --dry-run` first, above all if you deploy with `--yes`.
