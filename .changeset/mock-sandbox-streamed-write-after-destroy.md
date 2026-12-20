---
"@tailor-platform/sdk": patch
---

Fix `mockSandbox()` storing a file in a destroyed sandbox when `writeFile` was given a stream that was still open while the sandbox was destroyed. The write now rejects with `FAILED_PRECONDITION`.
