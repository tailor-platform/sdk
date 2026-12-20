---
"@tailor-platform/sdk": patch
---

Fix `mockSandbox()` rejecting `wait()`, `output()` and an `exec` with the same `idempotencyKey` with the error of an `onExec` handler that threw after the execution was canceled with `cancel()` or by destroying its sandbox. They now answer the `CANCELED` execution.
