---
"@tailor-platform/sdk-plugin-architecture": minor
"@tailor-platform/sdk-plugin-studio": minor
---

`tailor studio` has a new Data flow tab, between Architecture and ERD. It shows one TailorDB table at a time: which functions write and read it (with the file and line), which Auth service uses it as the user profile, the executors that run when it is created, updated or deleted and what each of them writes or starts in turn, and a notice when GraphQL clients can write the table directly, since those writes run the same executors. The list of tables marks how many functions write and read each one and how many executors it runs, and shows only the tables code uses until you choose `All`. In the Architecture tab, the resolver, executor, workflow and TailorDB cards now open the Data flow tab with the tables they use.

A plugin can now provide several Studio tabs: its first tab stays in `tailorUi`, which older Studio versions read, and further tabs go in `tailorUiTabs`, each with its own `id` and `entry`; and a link to a tab can carry a URL hash that the shell passes on to the plugin's page.
