---
"@tailor-platform/sdk": patch
---

A request that creates a workspace, starts or resumes a workflow, or runs a query or script is now sent again when its connection is not established within 20 seconds, as it already was when the connection is refused: nothing reached the Platform. Most other requests were already sent again. `tailor workspace create`, `tailor workflow start`, `tailor query`, and a `tailor deploy` that creates a workspace or runs a migration script no longer fail when that request times out once. When none of its three attempts connects, the request fails after about 60 seconds instead of 20. Uploads of function code and static website files are still not sent again.

When `tailor deploy`, `tailor tailordb migration test`, `tailor tailordb migration sync`, or `tailor tailordb migration resolve` creates a resource after such a timeout and the Platform answers that it already exists, the command now reports that error instead of taking the resource as created by its own first attempt.
