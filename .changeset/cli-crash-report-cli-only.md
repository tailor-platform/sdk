---
"@tailor-platform/sdk": patch
---

A programmatic API call, such as `deploy()`, no longer writes a crash report or prints where it saved one when the Platform returns an unexpected `AlreadyExists` for a resource it planned to create. `tailor` commands still write one.
