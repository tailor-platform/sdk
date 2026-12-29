---
"@tailor-platform/sdk": patch
---

Correct three places in the docs:

- `maxConcurrentExecutions: 1` on a workflow does not run its executions one after another when they start jobs, wait, or are retried: another execution can run in between.
- In one job, a second `.wait()` with the same wait point key does not fail: the job stops at the first one, and reaches the second after the answer. Each wait still needs its own key, because an answer goes to whichever wait is open.
- The examples of `iconv` in the runtime docs use `"CP932"` for files of Japanese Windows programs. `"Shift_JIS"` lacks characters such as `㈱` and `①`, so both reading and writing them with it throw.
