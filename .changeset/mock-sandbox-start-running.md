---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `mockSandbox()` no longer returns an already finished execution from `start` when the `onExec` handler returned without waiting, as the default handler does. `start` now returns a new execution as `RUNNING`, as the Platform does, and `refresh()`, `wait()` and `output()` show the result of the handler; `start` with the `idempotencyKey` of an earlier execution still returns that execution as it is now. A test that reads `status`, `exitCode`, `stdout` or `stderr` straight from what `start` returned must call `wait()` or `refresh()` first.
