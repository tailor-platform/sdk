---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Fix several details of Studio's Architecture, Data flow, Function run and ERD tabs: a workflow opens at its main job, even when it shares that job with another workflow; workflow triggers name their events; a job lists the executors that run on its job events; functions whose code is only partly analyzed no longer claim they read or write no table; a link clears a filter that would hide where it leads; tables used only as an auth user profile are listed; the GraphQL notice names only the executors a client write runs; Open in ERD appears only for the namespace the ERD tab draws; a reload keeps a tab's selection; each Function run card names its function; ERD diff colors show on related tables; and the function editor's search panel is readable in dark mode. In the analysis graph, a workflow now records the id of its main job.
