---
"@tailor-platform/sdk": minor
---

Add `tailor sandbox` commands (beta) to list, inspect and destroy the sandboxes that Functions create with `tailor.sandbox`: `tailor sandbox list`, `tailor sandbox get`, `tailor sandbox destroy` and `tailor sandbox executions`. A sandbox is given by its ID, or by its name with `--name`. The same operations are available as `listSandboxes`, `getSandbox`, `listSandboxExecutions` and `getSandboxExecution` from `@tailor-platform/sdk/cli`.
