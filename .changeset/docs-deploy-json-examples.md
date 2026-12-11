---
"@tailor-platform/sdk": patch
---

The `tailor deploy --dry-run --json` and `tailor deploy --json` examples in the bundled CLI docs now show what `tailor deploy` prints for the same plan. The `tailor deploy --json` example's `summary` now counts the changes of the `--dry-run --json` example, and its `applications` entry lists the `legacy-site` static website that the plan updates, with its URL.
