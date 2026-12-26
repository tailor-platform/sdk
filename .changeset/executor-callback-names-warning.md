---
"@tailor-platform/sdk": minor
---

Executor callbacks can use imports and the top-level `const`, `let`, `var`, and `function` declarations of their file, as TailorDB hooks and validators can. The callbacks are a trigger's `condition`, an incoming webhook's `response`, and an operation's `url`, `requestBody`, `variables`, and `args`. `tailor deploy` sends them with what they use; until now it sent them alone, and reading such a name threw a `ReferenceError`.

**Check these executors before you deploy:**

- A `condition` that uses such a name created no job, and nothing showed an error. After the next deploy, it starts to create jobs for the events that match it.
- A `condition` that caught the error with `try`, or checked the name with `typeof`, fell back to its other branch. It now uses the value, so it can start or stop creating jobs.
- A callback that uses an import or a variable named `args` or `user`, or named like a JavaScript built-in, such as `Event`, read the platform's variable of that name. It now reads the one of its file, so a `condition` can start or stop creating jobs.
- A webhook response, webhook, GraphQL operation, or workflow operation that failed this way starts to succeed.

Some things cannot be included: a destructured variable, a class, an `enum`, a global that the platform does not have, such as `performance`, a Node.js module, and code that makes the callback longer than 10,000 characters. Neither can anything used by a callback that a function call returns or another file defines: write the callback in the executor's file, directly in the trigger or operation or as a top-level `const` or `function`, with no spread after it, and create the executor and its trigger with functions that the file imports from `@tailor-platform/sdk`. When something cannot be included, `tailor deploy`, also with `--dry-run`, sends the callback alone, as before, and prints the new `executorCallbackNamesUnavailable` warning, which is also in the `warnings` of `tailor deploy --json` and `deploy()`. `tailor tailordb migration test` prints it too. Other code of the file that changes a declared variable, such as `LIMITS.max = 5;`, is left out without a warning. In a file whose operation is `function` or `jobFunction`, a Node-only global such as `process` and a Node.js module still stop the deploy with an error.
