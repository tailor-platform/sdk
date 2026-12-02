---
"@tailor-platform/sdk": patch
---

Apply `defaultDateRepresentation` in the `tailor-runtime` Vitest environment before your own setup files run, so a `t` date field parsed while a setup file loads follows the setting instead of staying a string.
