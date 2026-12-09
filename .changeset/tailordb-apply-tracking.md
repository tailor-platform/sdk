---
"@tailor-platform/sdk": patch
---

Fix two `deploy` calls running at the same time in one process interfering in their TailorDB step: one could fail creating a table it had already created, write the other project's migration schema to a table of its own, or skip one of its planned table deletions because the other deploy's migration deleted a table of the same name. Either deploy could be affected, including one without pending migrations. Deploys that run one after another, including `tailor deploy` with several configs, behave as before.
