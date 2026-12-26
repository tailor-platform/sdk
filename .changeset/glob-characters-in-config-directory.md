---
"@tailor-platform/sdk": patch
---

Load the right files when the path of the config's directory contains characters that glob patterns give a meaning, such as `[` or `{`. For a config in any other directory, only the `tailor workflow run` item below applies.

- In a directory such as `app [old]` or `x {a,b}`, relative `files` patterns did not match the directory's own files. `tailor generate`, `tailor deploy`, and the other commands that load these files found no tables, resolvers, executors, workflows, or HTTP adapters, or loaded those of the current directory or of a sibling that the name matches as a pattern, such as `x a`.
- In a directory such as `{a}`, `!` patterns and `ignores` did not exclude the files they match.
- `tailor workflow run` now also finds the jobs of a file whose path has a comma inside braces, such as `x {a,b}/jobs.ts`, and the `files` entry that a `WORKFLOW_START_TARGET_OUTSIDE_FILES` error suggests for such a file now matches it.

The next `tailor deploy` from such a directory creates the resources that were left out, and deletes the ones an earlier deploy created from files that should have been excluded or from another directory. A deleted table loses its data. Check the plan with `tailor deploy --dry-run` first:

- The deploy asks before it deletes a table, unless you pass `--yes`. It does not ask before it deletes an executor, a resolver, a workflow, or an HTTP adapter.
- When another directory's files defined a resource under the same name, the deploy updates it to this directory's definition without asking. A table then loses the fields that only the other definition has.
- The plan shows a removed HTTP adapter under the application's update, not as a deletion, and `--json` leaves it out.

In a TailorDB namespace with migrations, the deploy stops with `MIGRATION_SCHEMA_CHECK_FAILED` until you generate a migration for the difference.
