---
"@tailor-platform/sdk": patch
---

`tailor function run --watch` and `runFunctionWatch` now run the function again when you save an imported project file that only exports short constants (such as `export const LIMIT = 10;`), only exports enums, or only re-exports other files. Saving such a file could start no run before. Saving an imported file that the bundle leaves out because the function does not use it now runs the function too.
