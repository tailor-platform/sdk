---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-architecture": patch
---

`tailor login`, `tailor authconnection authorize`, `tailor seed studio --open`, `tailor tailordb erd serve --open`, and `tailor architecture serve --open` now warn that the browser could not be opened when the browser launcher exits with an error, such as `xdg-open` without a display, not only when it cannot be started.
