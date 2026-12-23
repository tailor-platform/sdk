---
"@tailor-platform/sdk": minor
---

Add `--severity` to `tailor function logs <execution-id>`, which shows only the log entries at that level or higher: `debug`, `info`, `warning`, or `error`. `console.log` lines rank with `debug`, so `--severity info` hides them.
