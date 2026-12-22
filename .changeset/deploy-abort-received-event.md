---
"@tailor-platform/sdk": minor
---

**Breaking change**: `deploy()`, exported from `@tailor-platform/sdk/cli`, reports an `abortReceived` event through `onProgress` when its `signal` aborts while it runs, so a caller can show that the deploy is stopping while a step it lets finish, such as a running `onDeployed` hook, is still under way. Code that switches over every `DeployProgressEvent` type should handle `abortReceived`; the event comes only when `deploy()` is given a `signal`.
