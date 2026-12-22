---
"@tailor-platform/sdk": patch
---

On Windows, `tailor function run --watch` now runs the function again when you save the temporary argument file it creates without `--arg-file`, or a watched file in a dot directory, `node_modules`, or the build output directory of the project.
