---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Fix several details of Studio's Architecture, Data flow and ERD tabs: a workflow opens at its main job, workflow triggers name their events, a job lists the executors that run on its job events, functions whose code is only partly analyzed no longer claim they read or write no table, a link clears a filter that would hide where it leads, ERD diff colors show on related tables, and the function editor's search panel is readable in dark mode. The analysis graph now marks a workflow's main job.
