---
"@tailor-platform/sdk": patch
---

`tailor deploy`, `tailor tailordb migration test`, and `deploy()` now list the resources under "The following resources will be deleted:" by resource type (`aigateway`, `application`, `auth.connection`, and so on), and the `DEPLOY_DUPLICATE_RESOURCE_NAME` error lists duplicate names, in its message and in `context.duplicates`, in the same order. Which resources and names they list is unchanged.
