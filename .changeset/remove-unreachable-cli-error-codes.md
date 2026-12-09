---
"@tailor-platform/sdk": patch
---

Drop seven error codes the `tailor` CLI never reported: `APP_ID_INVALID`, `AUTH_NAMESPACE_CONFLICT`, `MIGRATION_TEST_SNAPSHOT_NOT_FOUND`, `MIGRATION_TEST_SOURCE_AHEAD`, `PRUNE_AGE_INVALID`, `WORKFLOW_EXECUTION_NOT_SUCCESSFUL`, and `WORKSPACE_ROLE_INVALID`. The cases they described are still reported under another code, such as `INVALID_ARGUMENTS`, `DEPLOY_DUPLICATE_RESOURCE_NAME`, or `WORKFLOW_WAIT_TIMEOUT`, as before.
