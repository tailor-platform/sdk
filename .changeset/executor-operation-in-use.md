---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` and `tailor remove` deleting a secret, workflow, machine user, or application that only the operation of an executor uses, such as a secret that a `webhook` header names or the workflow that a `workflow` operation starts. Both commands, `deploy --dry-run` included, now stop with `SERVICE_IN_USE` before changing anything, as they already did for what an executor's trigger names. `tailor tailordb migration test --target-workspace-id` stops with the same error when an executor of another config uses the resource.

A CI job that deploys configs one at a time can newly stop when it deletes such a resource before it deploys the config whose executor uses it: deploy that config first, or both configs in the same `deploy`. When the executor is in the config that drops the resource, remove its use of the resource in the same `deploy`. Before `remove`, deploy the executor's config so that the executor stops using the resource.
