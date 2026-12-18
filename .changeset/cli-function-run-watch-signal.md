---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `close()` on the handle that `runFunctionWatch()` returns, exported from `@tailor-platform/sdk/cli`, also stops waiting for the run in flight, and that run no longer reports `finished` or `failed` after `close()`. The SDK does not cancel the run's execution. Code that waited for the last run's result after calling `close()` should wait for its `finished` or `failed` event first, then call `close()`. A run that a `scheduled` event announced no longer starts when `close()` is called from that event's callback.

`runFunctionWatch()` takes `signal`, an `AbortSignal`, and closes the watch when it aborts. If it aborts before the watch is set up, the call rejects with the signal's `reason`, at once while it waits for the Platform.
