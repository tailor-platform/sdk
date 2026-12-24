---
"@tailor-platform/sdk": minor
---

`tailor deploy`, also with `--dry-run`, now warns when an executor callback uses a name it cannot use on the Platform: an import or another variable from outside the callback, or a global that these callbacks do not have, such as `performance` or `tailor`. The callbacks are a trigger's `condition`, an incoming webhook's `response`, and an operation's `url`, `requestBody`, `variables`, and `args`. A `condition` that failed this way created no job, and nothing showed an error. The new `executorCallbackNamesUnavailable` warning names the executor, its file, the callback, and the names, and is also in the `warnings` of `tailor deploy --json` and `deploy()`. `tailor tailordb migration test` prints it too. The deploy goes on as before.
