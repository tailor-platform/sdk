---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` and `tailor remove` deleting a secret, workflow, machine user, or application that only the operation of an executor uses, such as a secret that a `webhook` header names or the workflow that a `workflow` operation starts. They also deleted an IdP client while a `webhook` header, an Auth service's SCIM config, or an OTLP exporter still named the secret in the client's vault, `idp-<namespace>-<client>`. Both commands, `deploy --dry-run` included, now stop with `SERVICE_IN_USE` before changing anything, as they already did for what an executor's trigger names. `tailor tailordb migration test --target-workspace-id` stops with the same error when an executor or SCIM config of another config, or an OTLP exporter, uses the resource.

A CI job that deploys configs one at a time can newly stop when it deletes such a resource before it deploys the config whose executor or SCIM config uses it: deploy that config first, or both configs in the same `deploy`. When the executor or SCIM config is in the config that drops the resource, remove its use of the resource in the same `deploy`. Before `remove`, remove the application that uses the resource, or deploy its config so that it stops using it. The SDK does not deploy OTLP exporters, so change or delete an exporter outside the SDK first.

The Platform's list of executors no longer returns their operation, so `listExecutorExecutors()` of the client from `initOperatorClient()` (`@tailor-platform/sdk/cli`) no longer types `targetConfig`, and code that reads it fails to type-check. Read the operation with `getExecutorExecutor()` instead.
