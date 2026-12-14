---
"@tailor-platform/sdk": patch
---

`tailor deploy`, `tailor tailordb migration test`, and `deploy()` now list, for each config, the resources whose deletion or replacement needs confirmation by resource type (`aigateway`, `application`, `auth.connection`, and so on). The order changes under "The following resources will be deleted:", under `Confirmation required on apply:` in a dry run's plan, and in the `delete` and `replace` entries of a dry run's `--json` `confirmations`. The `DEPLOY_DUPLICATE_RESOURCE_NAME` error lists duplicate names by resource type too, in its message and in `context.duplicates`, with duplicate BigQuery datasets of TailorDB replication destinations still last. Which resources and names they list is unchanged.
