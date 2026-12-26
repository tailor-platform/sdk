---
"@tailor-platform/sdk-codemod": patch
---

`v3/files-config-relative` now rewrites `files` and `ignores` patterns when the project directory's path contains characters that glob patterns give a meaning, such as `[` or `{`, instead of reporting that they match no files and need a rewrite by hand. It also no longer reports patterns that already match from the config's directory when that directory's path contains such characters.
