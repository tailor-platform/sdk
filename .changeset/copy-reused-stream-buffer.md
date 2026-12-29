---
"@tailor-platform/sdk": patch
---

`mockSandbox()` now copies the bytes passed to `writeFile` or returned from an `onExec` handler, and the bytes that `readFile`, `readFileStream`, and `exec` return. Until now, a `writeFile` from a stream that reuses one buffer for its chunks repeated the bytes of the last chunk, and changing a `Buffer` after `writeFile`, or the bytes of a command's output, also changed what the mock kept.
