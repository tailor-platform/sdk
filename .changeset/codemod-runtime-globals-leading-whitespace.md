---
"@tailor-platform/sdk-codemod": patch
---

Fix `tailor upgrade` aborting without migrating anything when a file that calls `new tailor.idp.Client(...)` has no imports and starts with a blank line, a space, or a byte order mark. The `v2/runtime-globals-opt-in` codemod now adds the `idp` import to such a file.
