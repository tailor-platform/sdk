---
"@tailor-platform/sdk": patch
---

`tailor deploy` and `analyzeApplication` now set up the bundle cache through one function, so they keep sharing one cache and invalidate it together when the SDK version or the lockfile changes.
