---
"@tailor-platform/sdk": patch
---

`tailor function logs <execution-id>` and `tailor function run` (also with `--watch` or `--async`) now show each frame of a stack trace at its own file. Before, a frame could be shown at the same line of another file, with that file's code, and a frame of an async function without a name was left out.
