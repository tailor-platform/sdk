---
"@tailor-platform/sdk": patch
---

Some commands read a resource before they change or run something. When that read fails, they now stop with the Platform's error, unless the Platform answers that the resource does not exist. Before, they went on as if it did not exist:

- `tailor secret create`, `tailor secret update`, `tailor secret delete`, and `tailor secret vault delete` changed a vault that a config manages without the warning, and `create` and `update` also without the confirmation.
- `tailor function run` and `runFunctionWatch()` ran a resolver with the nil UUID as the ID of its caller, and an executor with it as the ID of its actor. They now also stop for plain functions, `.js` files, and workflow jobs, which do not use the ID, and `tailor workflow run` stops before it bundles the job.
