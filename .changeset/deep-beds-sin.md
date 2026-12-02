---
"@tailor-platform/sdk": patch
---

Keep the run's config, workspace, profile, and env files in the follow-up commands that still dropped them, so a pasted command targets the same project and workspace:

- `tailor tailordb migration validate`: the `tailor tailordb migration script` commands for a migration whose required script is missing, and for `--strict`
- `tailor tailordb migration validate`, `tailor tailordb migration sync`, `tailor tailordb migration resolve`, and `tailor deploy`: `tailor tailordb migration generate`
- `tailor tailordb migration sync`: `tailor deploy` for the migrations still to apply
- `tailor workflow run`, `tailor function run --async`, and `tailor workflow prune`: the `tailor workflow prune` command for resources that could not be removed, or whose run could not be confirmed as not started, with `--include-unlabeled` when they carry no run label
- `tailor tailordb replication repair`: `tailor tailordb replication status`

`tailor deploy` no longer suggests `tailor tailordb migration generate --namespace <name>` when a local table definition is refused by existing records, an option `generate` rejects without `--init` or `--data-only`.
