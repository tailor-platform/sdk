---
"@tailor-platform/sdk": patch
---

In `mockSandbox()`, a `writeFile` from a stream that reuses one buffer for its chunks now writes each chunk as it was when the stream sent it. Until now, the file repeated the bytes of the last chunk.
