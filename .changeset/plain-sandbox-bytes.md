---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `mockSandbox()` now returns files and command output as a plain `Uint8Array`, as its types say, even when the test gave it a `Buffer`. A test that calls `toString()` on the result of `readFile` or on `stdoutBytes`, or compares either with a `Buffer` through `toEqual`, now fails. Read text with `readFile(path, { encoding: "utf-8" })` or `stdout`, and wrap the bytes in `Buffer.from(...)` to compare them with a `Buffer`.
