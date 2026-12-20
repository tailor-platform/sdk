---
"@tailor-platform/sdk": patch
---

Fix `readFile` of `mockSandbox()` answering `FAILED_PRECONDITION` instead of `INVALID_ARGUMENT` for a path outside `/workspace` on a destroyed sandbox, and counting such a call as activity of a live one. It now checks the path first, as the other file calls do.
