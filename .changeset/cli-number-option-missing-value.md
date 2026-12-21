---
"@tailor-platform/sdk": patch
---

A number option given without a value or with an empty one is now refused as an invalid argument (`Option --limit requires a value.`). `--limit=` used to be read as `--limit 0`, which lists everything, and `--limit` with nothing after it as `--limit 1`. This applies to `--limit` on the list and log commands and on `tailor workspace prune`, where `tailor workspace prune --limit --yes` deleted one workspace, and to `tailor organization tree --depth`.
