---
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

`tailor studio`, `tailor function ui`, and `tailor architecture serve` now always notice when the browser drops a request. Before, they could miss it while the request stayed open; no visible effect is known.
