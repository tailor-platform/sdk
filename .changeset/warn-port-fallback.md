---
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-function-ui": patch
---

`tailor tailordb erd serve`, `tailor studio`, and `tailor function ui` now warn when the port they would listen on is already in use, naming the port they listen on instead. Before, they moved to the next free port silently, so an SSH forward of the requested port could reach another service.
