---
"@tailor-platform/sdk": patch
---

Fix `getByName("")` of `mockSandbox()` returning a sandbox that was created without a name. It now rejects with `NOT_FOUND`.
