---
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Resolve the files each local page serves through one shared check that keeps a request inside the served directory. `tailor tailordb erd serve` now answers 403 for a path with a NUL character instead of serving the viewer page, and the Studio shell answers 404 instead of its fallback page for a path with a NUL character or one that leaves the served directory.
