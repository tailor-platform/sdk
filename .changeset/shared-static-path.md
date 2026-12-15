---
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Resolve the files each local page serves through one shared check that keeps a request inside the served directory. `tailor tailordb erd serve` now answers 403 for a path with a NUL character instead of 503, and the Studio shell answers 404 for it instead of serving its fallback page.
