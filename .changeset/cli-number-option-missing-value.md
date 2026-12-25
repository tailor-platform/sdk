---
"@tailor-platform/sdk": patch
---

A number option given without a value is now refused as an invalid argument (`Option --limit requires a value.`). `--limit` with nothing after it was read as `--limit 1`, so `tailor workspace prune --name "e2e-.*" --older-than 24h --limit --yes` deleted a single workspace, and `tailor organization tree --depth` ran with a depth of 1. On the list and log commands, where `--limit 0` means unlimited, `--limit=` was read as `--limit 0` and listed everything; it is refused too.
